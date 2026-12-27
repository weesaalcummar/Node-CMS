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
    assert.ok(loginGet.body.includes('bh-auth-brand-box'), '/login missing .bh-auth-brand-box');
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
      '/assets/images/baskethunt-wordmark.svg',
      '/assets/images/logo-mark.svg',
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
      '/',
      '/organization-profile',
      '/operating-mode',
      '/updates',
      '/migrations',
      '/modules',
      '/modules/identity',
      '/modules/tenants',
      '/modules/storage',
      '/modules/search',
      '/modules/media',
      '/modules/analytics',
      '/modules/communication',
      '/modules/communication?tab=overview',
      '/modules/communication?tab=providers',
      '/modules/communication?tab=identity',
      '/modules/communication?tab=sms',
      '/modules/communication?tab=whatsapp',
      '/modules/communication?tab=voice',
      '/modules/communication?tab=central',
      '/modules/communication?tab=outbox',
      '/modules/quota',
      '/modules/ip-security',
      '/plugins?tab=overview',
      '/plugins?tab=installed',
      '/plugins?tab=catalog',
      '/plugins?tab=upload',
      '/plugins?tab=details',
      '/plugins?tab=api',
      '/plugins?tab=compliance',
      '/plugins?tab=updates',
      '/plugins?tab=logs',
      '/tenants',
      '/themes',
      '/design',
      '/security',
      '/audit',
      '/media',
      '/media?view=list',
      '/developer/api',
      '/operations/jobs',
      '/settings/secrets',
      '/settings',
      '/profile',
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
      if (route === '/') assert.match(res.body, /Running build abcdef12/);
      activeCsrf = extractCsrfFromHtml(res.body);
    }

    // Install a verified catalog application so dynamic Tenant Admin app menus can be audited
    const installAppRes = await appInstance.app.inject({
      method: 'POST',
      url: '/plugins/catalog/install',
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
    assert.equal(switchRes.headers.location, '/tenant/users');
    updateJar(jar, switchRes.headers['set-cookie']);

    const tenantAdminRoutes = [
      '/tenant/app/bh-content-blocks',
      '/tenant/users',
      '/tenant/branding',
      '/tenant/ip-security',
      '/tenant/audit',
      '/tenant/settings',
    ];
    for (const route of tenantAdminRoutes) {
      const res = await appInstance.app.inject({
        method: 'GET',
        url: route,
        headers: { cookie: buildCookieHeader(jar) },
      });
      assert.equal(res.statusCode, 200, `Expected 200 on ${route}, got ${res.statusCode}`);
      assertCleanRenderedHtml(route, res.body, { expectAdminChrome: true });
      assert.ok(res.body.includes('/tenant/app/bh-content-blocks'), `${route}: expected dynamic app menu link`);
      assert.ok(!res.body.includes('<span>Tenant Dashboard</span>'), `${route}: Tenant Dashboard link must be removed`);
      assert.ok(!res.body.includes('<span>Application Workspace</span>'), `${route}: Application Workspace link must be removed`);
      assert.ok(!res.body.includes('<span>Usage &amp; Entitlements</span>'), `${route}: Usage & Entitlements link must be removed`);
      assert.ok(!res.body.includes('href="/tenant/media"'), `${route}: Tenant Media Library link must be removed`);
    }

    for (const removedRoute of ['/tenant/application', '/tenant/usage', '/tenant/media']) {
      const removedRes = await appInstance.app.inject({
        method: 'GET',
        url: removedRoute,
        headers: { cookie: buildCookieHeader(jar) },
      });
      assert.equal(removedRes.statusCode, 404, `Expected ${removedRoute} to return 404`);
    }

    // 6. Public SEO Gateway & Separated Health Probes
    const gatewayRes = await appInstance.app.inject({ method: 'GET', url: '/public/central-cms' });
    assert.equal(gatewayRes.statusCode, 200);
    assertCleanRenderedHtml('/public/central-cms', gatewayRes.body);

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
