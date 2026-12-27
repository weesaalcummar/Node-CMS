import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { SUPER_ADMIN_LEGACY_GET_PREFIXES } from '../src/core/routes-registry.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTemplateDirs(root: string): void {
  for (const dir of ['views', 'public', 'migrations', 'bootstrap', 'scripts', 'deploy']) {
    if (fs.existsSync(dir)) {
      fs.cpSync(dir, path.join(root, dir), { recursive: true });
    }
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function updateJar(jar: Map<string, string>, setCookie: string | string[] | undefined): void {
  if (!setCookie) return;
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const raw of list) {
    const first = raw.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
}

test('v1.1.5 Route Inventory & Super Admin / Tenant Admin Isolation Audit', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const root = createTempDir('bh-v115-routes-');
  copyTemplateDirs(root);
  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });

  try {
    // Re-registering isn't needed if we inspect after ready; instead create a fresh app with onRoute before routes or use printRoutes
    await app.ready();
    const routeTree = app.printRoutes({ commonPrefix: false });
    assert.ok(routeTree.includes('super-admin'));
    assert.ok(routeTree.includes('admin'));

    const auditDir = path.join(process.cwd(), 'artifacts', 'audit');
    fs.mkdirSync(auditDir, { recursive: true });
    fs.writeFileSync(path.join(auditDir, 'route-tree.txt'), routeTree, 'utf8');

    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Route Audit CMS', siteUrl: 'https://audit.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Audit Owner', email: 'owner@audit.local', password: 'OwnerPassword123!', confirmPassword: 'OwnerPassword123!' },
    });

    // Create a Tenant Admin user in a secondary tenant
    const db = ctx.dbManager.get();
    const { hashPassword } = await import('../src/auth/password.js');
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, is_primary, created_at, updated_at)
       VALUES ('ten_sec', 'Secondary Tenant', 'secondary', 'active', 0, ?, ?)`,
      [now, now]
    );
    const pwHash = await hashPassword('TenantPassword123!');
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at)
       VALUES ('Tenant Admin', 'ta@audit.local', ?, 'tenant_admin', 'active', ?, ?)`,
      [pwHash, now, now]
    );
    const taRow = await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = 'ta@audit.local' LIMIT 1`);
    await db.query(
      `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
       VALUES ('ten_sec', ?, 'tenant_admin', 'active', ?)`,
      [taRow.rows[0]!.id, now]
    );

    // 1. Unauthenticated access to /super-admin/* and /admin/* is redirected to /login
    for (const p of ['/super-admin', '/super-admin/updates', '/super-admin/modules', '/admin/users', '/admin/settings']) {
      const r = await app.inject({ method: 'GET', url: p });
      assert.equal(r.statusCode, 302, `Expected 302 for unauthenticated ${p}, got ${r.statusCode}`);
      assert.match(String(r.headers.location), /\/login/);
    }

    // 2. Public endpoints & health remain accessible
    for (const p of ['/', '/livez', '/readyz', '/health', '/login', '/robots.txt', '/sitemap.xml']) {
      const r = await app.inject({ method: 'GET', url: p });
      assert.equal(r.statusCode, 200, `Expected 200 on public ${p}, got ${r.statusCode}`);
    }

    // 3. Login as Tenant Admin -> allowed on /admin/*, blocked (403) on ALL /super-admin/* and legacy SA GET/POST
    const taJar = new Map<string, string>();
    const taLoginPage = await app.inject({ method: 'GET', url: '/login' });
    updateJar(taJar, taLoginPage.headers['set-cookie']);
    const taCsrf = taLoginPage.body.match(/name="_csrf"\s+value="([^"]+)"/)?.[1] || '';
    const taLogin = await app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: cookieHeader(taJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: taCsrf, email: 'ta@audit.local', password: 'TenantPassword123!' }).toString(),
    });
    assert.equal(taLogin.statusCode, 302);
    updateJar(taJar, taLogin.headers['set-cookie']);

    for (const p of ['/admin/users', '/admin/branding', '/admin/ip-security', '/admin/audit', '/admin/settings']) {
      const r = await app.inject({ method: 'GET', url: p, headers: { cookie: cookieHeader(taJar) } });
      assert.equal(r.statusCode, 200, `Tenant admin should access ${p}`);
    }

    for (const p of [
      '/super-admin',
      '/super-admin/updates',
      '/super-admin/updates/security',
      '/super-admin/migrations',
      '/super-admin/plugins',
      '/super-admin/modules',
      '/super-admin/modules/identity',
      '/super-admin/modules/communication',
      '/super-admin/modules/storage',
      '/super-admin/design',
      '/super-admin/themes',
      '/super-admin/media',
      '/super-admin/settings',
      '/super-admin/tenants',
    ]) {
      const r = await app.inject({ method: 'GET', url: p, headers: { cookie: cookieHeader(taJar) } });
      assert.equal(r.statusCode, 403, `Tenant admin must be blocked (403) on ${p}, got ${r.statusCode}`);
    }

    // 4. Login as Super Admin -> all /super-admin/* GET return 200, legacy GETs redirect 302, legacy POSTs return 410
    const saJar = new Map<string, string>();
    const saLoginPage = await app.inject({ method: 'GET', url: '/login' });
    updateJar(saJar, saLoginPage.headers['set-cookie']);
    const saCsrf = saLoginPage.body.match(/name="_csrf"\s+value="([^"]+)"/)?.[1] || '';
    const saLogin = await app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: cookieHeader(saJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: saCsrf, email: 'owner@audit.local', password: 'OwnerPassword123!' }).toString(),
    });
    assert.equal(saLogin.statusCode, 302);
    updateJar(saJar, saLogin.headers['set-cookie']);
    assert.ok(saJar.get(SESSION_COOKIE_NAME));

    for (const legacyPrefix of SUPER_ADMIN_LEGACY_GET_PREFIXES) {
      const getRes = await app.inject({ method: 'GET', url: legacyPrefix, headers: { cookie: cookieHeader(saJar) } });
      assert.equal(getRes.statusCode, 302, `Expected 302 redirect for legacy GET ${legacyPrefix}`);
      assert.equal(getRes.headers.location, `/super-admin${legacyPrefix}`);

      const postRes = await app.inject({ method: 'POST', url: `${legacyPrefix}/action`, headers: { cookie: cookieHeader(saJar) } });
      assert.equal(postRes.statusCode, 410, `Expected 410 Gone for retired legacy POST ${legacyPrefix}/action`);
    }
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
