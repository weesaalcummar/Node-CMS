import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';

function updateJar(jar: Record<string, string>, setCookie: string | string[] | undefined): void {
  if (!setCookie) return;
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const raw of list) {
    const eq = raw.indexOf('=');
    const semi = raw.indexOf(';');
    if (eq <= 0) continue;
    const name = raw.slice(0, eq).trim();
    const val = (semi === -1 ? raw.slice(eq + 1) : raw.slice(eq + 1, semi)).trim();
    if (!val || /Max-Age=0/i.test(raw)) {
      delete jar[name];
    } else {
      jar[name] = val;
    }
  }
}

function buildCookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractCsrfFromHtml(html: string): string {
  const m = html.match(/<meta name="csrf-token" content="([^"]+)"/) || html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(m?.[1], 'Expected CSRF token in HTML');
  return m[1]!;
}

const BANNED_UI_REGRESSIONS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'bh-module-head', pattern: /(?:["'\s])bh-module-head(?=["'\s])/ },
  { label: 'bh-kpi-blue', pattern: /(?:["'\s])bh-kpi-blue(?=["'\s])/ },
  { label: 'bh-kpi-green', pattern: /(?:["'\s])bh-kpi-green(?=["'\s])/ },
  { label: 'bh-kpi-slate', pattern: /(?:["'\s])bh-kpi-slate(?=["'\s])/ },
  { label: 'bh-kpi-meta', pattern: /(?:["'\s])bh-kpi-meta(?=["'\s])/ },
  { label: 'bh-kpi-val', pattern: /(?:["'\s])bh-kpi-val(?=["'\s])/ },
  { label: 'var(--border)', pattern: /var\(--border\)/ },
  { label: 'var(--surface)', pattern: /var\(--surface\)/ },
  { label: 'var(--err-text)', pattern: /var\(--err-text\)/ },
];

function assertCleanRenderedHtml(route: string, html: string, options: { expectAdminChrome?: boolean } = {}): void {
  assert.ok(html.includes('<!doctype html>') || html.includes('<!DOCTYPE html>'), `${route}: missing HTML doctype`);
  assert.ok(!/\{\{|\{%/.test(html), `${route}: unrendered Nunjucks syntax detected`);
  for (const banned of BANNED_UI_REGRESSIONS) {
    assert.ok(!banned.pattern.test(html), `${route}: banned/stale CSS class or token "${banned.label}" found in rendered HTML`);
  }
  if (options.expectAdminChrome) {
    assert.ok(html.includes('class="bh-brand-header"'), `${route}: missing .bh-brand-header`);
    assert.ok(html.includes('bh-brand-box-expanded'), `${route}: missing .bh-brand-box-expanded`);
    assert.ok(html.includes('bh-brand-box-mini'), `${route}: missing .bh-brand-box-mini`);
    assert.ok(html.includes('id="bh-page-skeleton"'), `${route}: missing skeleton preloader`);
  }
}

test('End-to-End UI & Asset Audit: every route across Super Admin, Application Admin, Modules, Auth, Installer & Public Gateway', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-ui-audit-'));
  const sharedRoot = path.join(tmpDir, 'shared');
  const releasesRoot = path.join(tmpDir, 'releases');
  const pointerFile = path.join(tmpDir, 'current-release.json');

  const prevEnv = {
    BH_ALLOW_SQLITE_TEST: process.env.BH_ALLOW_SQLITE_TEST,
  };
  process.env.BH_ALLOW_SQLITE_TEST = 'true';

  fs.writeFileSync(path.join(tmpDir, 'BUILD-INFO.json'), JSON.stringify({commitSha:'abcdef12'.repeat(5)}));
  const appInstance = await createCmsApp({
    releaseDir: tmpDir,
    appRoot: process.cwd(),
    sharedRoot,
    releasesRoot,
    pointerFile,
    consoleLogging: false,
    skipAutoReload: true,
  });

  try {
    // 1. Pre-install installer wizard route & assets
    const installRes = await appInstance.app.inject({ method: 'GET', url: '/install' });
    assert.equal(installRes.statusCode, 200, 'GET /install should return 200');
    assertCleanRenderedHtml('/install', installRes.body);
    const installCsrf = extractCsrfFromHtml(installRes.body);

    const jar: Record<string, string> = {};
    updateJar(jar, installRes.headers['set-cookie']);

    // Complete installation
    const execRes = await appInstance.app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: {
        cookie: buildCookieHeader(jar),
        'x-csrf-token': installCsrf,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'BasketHunt Audit CMS',
        site_url: 'http://127.0.0.1:3000',
        timezone: 'UTC',
        language: 'en',
        admin_name: 'Audit Admin',
        admin_email: 'audit@baskethunt.com',
        admin_password: 'AuditPassword123!',
        admin_password_confirm: 'AuditPassword123!',
      }),
    });
    assert.equal(execRes.statusCode, 200);
    assert.equal(JSON.parse(execRes.body).ok, true);

    // 2. Login page UI check (must render branded auth box & zero moon button)
    const loginGet = await appInstance.app.inject({ method: 'GET', url: '/login' });
    assert.equal(loginGet.statusCode, 200);
    assertCleanRenderedHtml('/login', loginGet.body);
    assert.ok(loginGet.body.includes('bh-auth-card-logo'), '/login missing .bh-auth-card-logo');
    assert.ok(!loginGet.body.includes('bh-auth-brand-box'), '/login should not contain floating .bh-auth-brand-box');
    assert.ok(!loginGet.body.includes('bhToggleTheme'), '/login must not contain dark mode toggle');
    updateJar(jar, loginGet.headers['set-cookie']);
    const loginCsrf = extractCsrfFromHtml(loginGet.body);

    const loginPost = await appInstance.app.inject({
      method: 'POST',
      url: '/login',
      headers: {
        cookie: buildCookieHeader(jar),
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: loginCsrf,
        email: 'audit@baskethunt.com',
        password: 'AuditPassword123!',
      }).toString(),
    });
    assert.equal(loginPost.statusCode, 302);
    updateJar(jar, loginPost.headers['set-cookie']);

    // 3. Static asset verification (CSS, JS, expanded & collapsed SVGs)
    for (const assetUrl of [
      '/assets/css/baskethunt.css',
      '/assets/js/cms.js',
      '/assets/images/brand/web-logo-330.png',
      '/assets/images/brand/site-icon-32.png',
      '/assets/images/brand/site-icon-64.png',
    ]) {
      const aRes = await appInstance.app.inject({ method: 'GET', url: assetUrl });
      assert.equal(aRes.statusCode, 200, `${assetUrl} must return 200`);
    }

    const cssRes = await appInstance.app.inject({ method: 'GET', url: '/assets/css/baskethunt.css' });
    assert.ok(cssRes.body.includes('.bh-brand-box-expanded'), 'CSS must define .bh-brand-box-expanded');
    assert.ok(cssRes.body.includes('.bh-brand-box-mini'), 'CSS must define .bh-brand-box-mini');
    assert.ok(cssRes.body.includes('background: var(--chrome-bg)'), 'CSS .bh-brand-header must match obsidian chrome background');
    assert.ok(cssRes.body.includes('.bh-perm-check-item'), 'CSS must define .bh-perm-check-item');

    // 4. Every Super Admin page + tab + module detail + public gateway
    const superAdminRoutes = [
      '/super-admin',
      '/super-admin/organization-profile',
      '/super-admin/operating-mode',
      '/super-admin/updates',
      '/super-admin/migrations',
      '/super-admin/modules',
      '/super-admin/modules/identity',
      '/super-admin/modules/tenants',
      '/super-admin/modules/storage',
      '/super-admin/modules/search',
      '/super-admin/modules/media',
      '/super-admin/modules/analytics',
      '/super-admin/modules/communication',
      '/super-admin/modules/communication?tab=overview',
      '/super-admin/modules/communication?tab=providers',
      '/super-admin/modules/communication?tab=identity',
      '/super-admin/modules/communication?tab=sms',
      '/super-admin/modules/communication?tab=whatsapp',
      '/super-admin/modules/communication?tab=voice',
      '/super-admin/modules/communication?tab=central',
      '/super-admin/modules/communication?tab=outbox',
      '/super-admin/modules/quota',
      '/super-admin/modules/ip-security',
      '/super-admin/plugins?tab=overview',
      '/super-admin/plugins?tab=installed',
      '/super-admin/plugins?tab=catalog',
      '/super-admin/plugins?tab=upload',
      '/super-admin/plugins?tab=details',
      '/super-admin/plugins?tab=api',
      '/super-admin/plugins?tab=compliance',
      '/super-admin/plugins?tab=updates',
      '/super-admin/plugins?tab=logs',
      '/super-admin/tenants',
      '/super-admin/themes',
      '/super-admin/design',
      '/super-admin/security',
      '/super-admin/audit',
      '/super-admin/media',
      '/super-admin/media?view=list',
      '/super-admin/developer/api',
      '/super-admin/operations/jobs',
      '/super-admin/settings/secrets',
      '/super-admin/settings',
      '/super-admin/profile',
    ];

    let activeCsrf = '';
    for (const route of superAdminRoutes) {
      const res = await appInstance.app.inject({
        method: 'GET',
        url: route,
        headers: { cookie: buildCookieHeader(jar) },
      });
      assert.equal(res.statusCode, 200, `Expected 200 on ${route}, got ${res.statusCode}`);
      assertCleanRenderedHtml(route, res.body, { expectAdminChrome: true });
      if (route === '/super-admin') assert.match(res.body, /Running build abcdef12/);
      activeCsrf = extractCsrfFromHtml(res.body);
    }

    // Install a verified catalog application so dynamic Tenant Admin app menus can be audited
    const installAppRes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/plugins/catalog/install',
      headers: {
        cookie: buildCookieHeader(jar),
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: activeCsrf,
        plugin_id: 'bh-content-blocks',
      }).toString(),
    });
    assert.equal(installAppRes.statusCode, 302);

    // 5. Switch to Application/Tenant Admin panel & verify every Tenant Admin route + dynamic app menu
    const switchRes = await appInstance.app.inject({
      method: 'POST',
      url: '/context/switch-panel',
      headers: {
        cookie: buildCookieHeader(jar),
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: activeCsrf,
        panel: 'tenant_admin',
      }).toString(),
    });
    assert.equal(switchRes.statusCode, 302);
    assert.equal(switchRes.headers.location, '/admin/users');
    updateJar(jar, switchRes.headers['set-cookie']);

    const tenantAdminRoutes = [
      '/app/bh-content-blocks',
      '/admin/users',
      '/admin/branding',
      '/admin/ip-security',
      '/admin/audit',
      '/admin/settings',
    ];
    for (const route of tenantAdminRoutes) {
      const res = await appInstance.app.inject({
        method: 'GET',
        url: route,
        headers: { cookie: buildCookieHeader(jar) },
      });
      assert.equal(res.statusCode, 200, `Expected 200 on ${route}, got ${res.statusCode}`);
      assertCleanRenderedHtml(route, res.body, { expectAdminChrome: true });
      assert.doesNotMatch(res.body, /Central Management|Connected Applications|>Applications<|No active applications installed/);
      assert.ok(!res.body.includes('<span>Tenant Dashboard</span>'), `${route}: Tenant Dashboard link must be removed`);
      assert.ok(!res.body.includes('<span>Application Workspace</span>'), `${route}: Application Workspace link must be removed`);
      assert.ok(!res.body.includes('<span>Usage &amp; Entitlements</span>'), `${route}: Usage & Entitlements link must be removed`);
      assert.ok(!res.body.includes('href="/admin/media"'), `${route}: Tenant Media Library link must be removed`);
    }

    for (const removedRoute of ['/admin/application', '/admin/usage', '/admin/media']) {
      const removedRes = await appInstance.app.inject({
        method: 'GET',
        url: removedRoute,
        headers: { cookie: buildCookieHeader(jar) },
      });
      assert.equal(removedRes.statusCode, 404, `Expected ${removedRoute} to return 404`);
    }

    // 6. Public SEO Gateway & Separated Health Probes
    const gatewayRes = await appInstance.app.inject({ method: 'GET', url: '/' });
    assert.equal(gatewayRes.statusCode, 200);
    assertCleanRenderedHtml('/', gatewayRes.body);

    const { app, ctx } = appInstance;
    const headers = { cookie: buildCookieHeader(jar) };
    const home = await app.inject({ url: '/', headers });
    assert.equal(home.statusCode, 200);
    assert.match(home.body, /Website connected/);
    assert.match(home.body, /canonical" href="http:\/\/127.0.0.1:3000\/"/);
    assert.doesNotMatch(home.body, /super-admin|csrf-token|Central Management/);
    assert.equal((await app.inject({url: '/tenant/users'})).headers.location, '/admin/users');
    assert.equal((await app.inject({url: '/super-admin'})).headers.location, '/login');
    assert.match(String(loginGet.headers['x-robots-tag']), /noindex/);
    const switchBack = await app.inject({
      method: 'POST',
      url: '/context/switch-panel',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: activeCsrf, panel: 'super_admin' }).toString(),
    });
    updateJar(jar, switchBack.headers['set-cookie']);
    const saHeaders = { cookie: buildCookieHeader(jar) };
    assert.match((await app.inject({url: '/super-admin', headers: saHeaders})).body, /All Modules/);

    const db = ctx.dbManager.get();
    const table = db.table('public_content_declarations');
    await db.query(`INSERT INTO ${table}
      (content_id, tenant_id, app_slug, plugin_id, slug, title, body_text, visibility, indexable, canonical_url, updated_at)
      VALUES ('home-test', ?, 'content', 'bh-content-blocks', 'home', 'Published home', 'Hello', 'public', 1, '/', ?)`,
      [(await db.query<{tenant_id:string}>(`SELECT tenant_id FROM ${db.table('tenants')} WHERE is_primary = 1`)).rows[0]!.tenant_id, new Date().toISOString()]);
    assert.match((await app.inject({url: '/'})).body, /Published home/);
    assert.equal((await app.inject({url: '/public/content/home'})).headers.location, '/');
    await db.query(`UPDATE ${table} SET slug = 'sample', canonical_url = NULL WHERE content_id = 'home-test'`);
    assert.match((await app.inject({url: '/sitemap.xml'})).body, /public\/content\/sample/);
    await db.query(`UPDATE ${table} SET indexable = 0 WHERE content_id = 'home-test'`);
    assert.doesNotMatch((await app.inject({url: '/sitemap.xml'})).body, /sample/);
    assert.equal((await app.inject({url: '/public/content/sample'})).headers['x-robots-tag'], 'noindex');
    await db.query(`UPDATE ${table} SET visibility = 'private' WHERE content_id = 'home-test'`);
    assert.equal((await app.inject({url: '/public/content/sample'})).statusCode, 404);

    const updater = ctx.gitReleaseService;
    const originalFetch = globalThis.fetch;
    const head = 'b'.repeat(40);
    const source = 'c'.repeat(40);
    const originalRemote = updater.resolveRemoteConfig();
    const resolve = updater.resolveRemoteConfig;
    try {
      updater.resolveRemoteConfig = () => ({ ...originalRemote, useGitHubHttpsApi: true, patToken: 'test' });
      const commit = (sha:string, from:string, ver = '2.2.3') => ({sha,commit:{
        message: 'chore(production): publish v' + ver + ' from ' + from + ' [skip ci]',
        committer:{date:'2026-12-27T10:00:00Z'}
      }});
      const installed = commit('a'.repeat(40), 'abcdef12'.repeat(5), '2.2.1');
      let list = [commit(head,source,'2.2.3'), commit('e'.repeat(40),'f'.repeat(40),'2.2.2'), installed];
      globalThis.fetch = async url => Response.json(String(url).includes('/branches/') ? {commit:{sha:list[0]!.sha}} : list);
      assert.equal((await updater.checkForUpdates()).incoming?.length, 2);
      const updates = await app.inject({url:'/super-admin/updates',headers: saHeaders});
      assert.match(updates.body, /Available Updates \(2\)/);
      assert.match(updates.body, /v2\.2\.2/);
      assert.match(updates.body, /v2\.2\.3/);
      list = [installed];
      assert.equal((await updater.checkForUpdates()).lastCheckStatus, 'up_to_date');
      assert.doesNotMatch((await app.inject({url:'/super-admin/updates',headers: saHeaders})).body, /action="\/updates\/git\/download"/);
    } finally {
      updater.resolveRemoteConfig = resolve;
      globalThis.fetch = originalFetch;
    }

    const liveProbe = await appInstance.app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(liveProbe.statusCode, 200);
    const readyProbe = await appInstance.app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(readyProbe.statusCode, 200);
  } finally {
    await appInstance.app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevEnv.BH_ALLOW_SQLITE_TEST === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevEnv.BH_ALLOW_SQLITE_TEST;
  }
});
