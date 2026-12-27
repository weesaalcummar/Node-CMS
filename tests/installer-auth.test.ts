import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { CMS_VERSION, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from '../src/core/constants.js';

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string | null {
  if (!setCookieHeader) return null;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    if (raw.startsWith(`${name}=`)) {
      return raw.split(';')[0]?.slice(name.length + 1) ?? null;
    }
  }
  return null;
}

test('End-to-end installer, authentication, CSRF, rate limiting, security headers, and session lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-auth-'));
  const { app, ctx } = await createCmsApp({
    appRoot: process.cwd(),
    sharedRoot: path.join(tmpDir, 'shared'),
    releasesRoot: path.join(tmpDir, 'releases'),
    pointerFile: path.join(tmpDir, 'current-release.json'),
    consoleLogging: false,
    skipAutoReload: true,
  });

  const prevAllowSqlite = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';

  try {
    // 1. Uninstalled site redirects / to /install
    const rootRes = await app.inject({ method: 'GET', url: '/' });
    assert.equal(rootRes.statusCode, 302);
    assert.equal(rootRes.headers.location, '/install');

    // 2. Light-only redesigned 4-step installer without token or dark mode toggle
    const installGet = await app.inject({ method: 'GET', url: '/install' });
    assert.equal(installGet.statusCode, 200);
    assert.ok(installGet.headers['content-security-policy']);
    assert.match(installGet.body, /bh-light-only/);
    assert.match(installGet.body, /baskethunt-wordmark\.svg/);
    assert.ok(!installGet.body.includes('setup_token'));
    assert.ok(!installGet.body.includes('toggleTheme'));
    assert.ok(!installGet.body.includes('Installation ID'));
    assert.ok(!installGet.body.includes('Embedded SQLite'));
    const preCsrf = extractCookieValue(installGet.headers['set-cookie'], CSRF_COOKIE_NAME);
    assert.ok(preCsrf);

    // Logo assets serve cleanly before installation completes
    const logoRes = await app.inject({ method: 'GET', url: '/assets/images/baskethunt-wordmark.svg' });
    assert.equal(logoRes.statusCode, 200);
    assert.match(String(logoRes.headers['content-type']), /svg/i);

    for (const privatePath of ['/private/config/app.json', '/shared/config/app.json', '/.env', '/src/server.ts', '/package.json']) {
      const blocked = await app.inject({ method: 'GET', url: privatePath });
      assert.equal(blocked.statusCode, 404, `Expected 404 for ${privatePath}`);
    }

    // 3. Reject SQLite over HTTP when production mode flag is off
    delete process.env.BH_ALLOW_SQLITE_TEST;
    const blockSqliteRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${preCsrf}`,
        'x-csrf-token': preCsrf!,
        'content-type': 'application/json',
      },
      payload: {
        db_driver: 'sqlite',
        site_name: 'Test CMS',
        site_url: 'http://localhost:3000',
        timezone: 'UTC',
        language: 'en',
        admin_name: 'Test Admin',
        admin_email: 'admin@baskethunt.test',
        admin_password: 'StrongPassword123',
        admin_password_confirm: 'StrongPassword123',
      },
    });
    assert.equal(blockSqliteRes.statusCode, 400);
    process.env.BH_ALLOW_SQLITE_TEST = 'true';

    // 4. Reject installer without CSRF token
    const noCsrfRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${preCsrf}`,
        'content-type': 'application/json',
      },
      payload: { db_driver: 'sqlite' },
    });
    assert.equal(noCsrfRes.statusCode, 403);

    // 5. Execute direct token-free installation (no setup token required)
    const installRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${preCsrf}`,
        'x-csrf-token': preCsrf!,
        'content-type': 'application/json',
      },
      payload: {
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'BasketHunt Test Site',
        site_url: 'http://localhost:3000',
        timezone: 'UTC',
        language: 'en',
        admin_name: 'Super Tester',
        admin_email: 'admin@baskethunt.test',
        admin_password: 'StrongPassword123',
        admin_password_confirm: 'StrongPassword123',
      },
    });
    assert.equal(installRes.statusCode, 200);
    const installBody = installRes.json() as { ok: boolean; version: string; installationId?: string };
    assert.equal(installBody.ok, true);
    assert.equal(installBody.version, CMS_VERSION);
    assert.equal(installBody.installationId, undefined);

    // 6. Installer is permanently disabled after completion
    const reInstallGet = await app.inject({ method: 'GET', url: '/install' });
    assert.equal(reInstallGet.statusCode, 302);
    assert.equal(reInstallGet.headers.location, '/login');
    const reInstallPost = await app.inject({ method: 'POST', url: '/install/execute', payload: {} });
    assert.equal(reInstallPost.statusCode, 403);

    // 7. Unauthenticated access to dashboard / updates / settings redirects to /login
    for (const protectedUrl of ['/super-admin', '/super-admin/updates', '/super-admin/settings', '/super-admin/profile']) {
      const r = await app.inject({ method: 'GET', url: protectedUrl });
      assert.equal(r.statusCode, 302, `Expected redirect for ${protectedUrl}`);
      assert.equal(r.headers.location, '/login');
    }

    // 8. Login flow with session cookie
    const loginGet = await app.inject({ method: 'GET', url: '/login' });
    const loginCsrf = extractCookieValue(loginGet.headers['set-cookie'], CSRF_COOKIE_NAME)!;

    const loginRes = await app.inject({
      method: 'POST',
      url: '/login',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${loginCsrf}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: loginCsrf,
        email: 'admin@baskethunt.test',
        password: 'StrongPassword123',
      }).toString(),
    });
    assert.equal(loginRes.statusCode, 302);
    assert.equal(loginRes.headers.location, '/super-admin');
    const sessionCookie = extractCookieValue(loginRes.headers['set-cookie'], SESSION_COOKIE_NAME);
    assert.ok(sessionCookie);

    // Verify HttpOnly flag on session cookie
    const rawSetCookie = String(loginRes.headers['set-cookie']);
    assert.match(rawSetCookie, /HttpOnly/i);

    // 9. Authenticated dashboard renders real data & zero stack leaks
    const dashRes = await app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    assert.equal(dashRes.statusCode, 200);
    assert.match(dashRes.body, /BasketHunt Test Site/);
    assert.ok(dashRes.body.includes(`CMS v${CMS_VERSION}</span>`));
    assert.match(dashRes.body, /admin@baskethunt\.test/);
    assert.ok(!dashRes.body.includes('Installation ID'));
    assert.ok(!dashRes.body.includes(ctx.configStore.get()!.installationId));

    // 10. XSS autoescaping test via settings site_name
    const settingsGet = await app.inject({
      method: 'GET',
      url: '/super-admin/settings',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    const csrfMatch = settingsGet.body.match(/name="csrf-token"\s+content="([a-f0-9]+)"/);
    assert.ok(csrfMatch);
    const sessionCsrf = csrfMatch[1]!;

    await app.inject({
      method: 'POST',
      url: '/super-admin/settings',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sessionCsrf,
        site_name: '<script>alert(1)</script>Safe Site',
        site_url: 'http://localhost:3000',
        timezone: 'UTC',
        language: 'en',
        log_level: 'info',
        backup_retention_count: '5',
      }).toString(),
    });

    const dashAfter = await app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    assert.ok(!dashAfter.body.includes('<script>alert(1)</script>'));
    assert.ok(dashAfter.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    // 11. Logout revokes session on server
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/logout',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ _csrf: sessionCsrf }).toString(),
    });
    assert.equal(logoutRes.statusCode, 302);
    const dashAfterLogout = await app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    assert.equal(dashAfterLogout.statusCode, 302);

    // 12. Rate limiting blocks after 5 failed attempts
    for (let i = 0; i < 5; i++) {
      const fail = await app.inject({
        method: 'POST',
        url: '/login',
        headers: {
          cookie: `${CSRF_COOKIE_NAME}=${loginCsrf}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        payload: new URLSearchParams({
          _csrf: loginCsrf,
          email: 'brute@baskethunt.test',
          password: 'WrongPassword123',
        }).toString(),
      });
      assert.equal(fail.statusCode, 401);
    }
    const locked = await app.inject({
      method: 'POST',
      url: '/login',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${loginCsrf}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: loginCsrf,
        email: 'brute@baskethunt.test',
        password: 'WrongPassword123',
      }).toString(),
    });
    assert.equal(locked.statusCode, 429);
  } finally {
    if (prevAllowSqlite === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllowSqlite;
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
