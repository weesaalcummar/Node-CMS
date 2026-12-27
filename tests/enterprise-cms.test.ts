import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { ACTIVE_PANEL_COOKIE, ACTIVE_TENANT_COOKIE } from '../src/enterprise/enterprise-context.js';
import { ipMatchesRule, isValidCidrOrIp, IpPolicyService } from '../src/enterprise/ip-policy.js';
import { validatePluginCompliance } from '../src/enterprise/plugin-validator.js';
import {
  isSafeWebhookTargetUrl,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../src/enterprise/webhook-service.js';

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

function buildMultipartUpload(fieldName: string, fileName: string, mimeType: string, content: Buffer): { body: Buffer; contentType: string } {
  const boundary = `----bhBoundary${Math.random().toString(16).slice(2)}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([header, content, footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// Valid 1x1 transparent PNG
const SAMPLE_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);


test('IPv4/IPv6 CIDR matcher, validator, and fail-closed policy evaluator', async () => {
  assert.equal(isValidCidrOrIp('10.0.0.0/8'), true);
  assert.equal(isValidCidrOrIp('192.168.1.42'), true);
  assert.equal(isValidCidrOrIp('2001:db8::/32'), true);
  assert.equal(isValidCidrOrIp('10.0.0.1/99'), false);
  assert.equal(isValidCidrOrIp('not-an-ip'), false);

  assert.equal(ipMatchesRule('10.12.34.56', '10.0.0.0/8'), true);
  assert.equal(ipMatchesRule('::ffff:10.12.34.56', '10.0.0.0/8'), true);
  assert.equal(ipMatchesRule('11.0.0.1', '10.0.0.0/8'), false);
  assert.equal(ipMatchesRule('2001:db8:abcd::1', '2001:db8::/32'), true);
  assert.equal(ipMatchesRule('2001:db9::1', '2001:db8::/32'), false);

  // Fail closed when database evaluation throws
  const brokenPolicy = new IpPolicyService(() => {
    throw new Error('db offline');
  });
  const evalRes = await brokenPolicy.evaluate('tn_primary_001', 'app_central_cms', '10.0.0.1');
  assert.equal(evalRes.allowed, false);
  assert.equal(evalRes.failClosed, true);
});

test('Plugin compliance gatekeeper enforces BasketHunt-only & shared service rules', () => {
  const good = validatePluginCompliance({
    pluginId: 'bh-sample-blocks',
    name: 'BasketHunt Sample Blocks',
    version: '1.2.0',
    author: 'BasketHunt',
    servicesUsed: ['storage', 'search', 'analytics'],
    permissions: ['blocks:read'],
    apiCapabilities: [
      {
        operationId: 'list-blocks',
        method: 'GET',
        path: '/api/v1/blocks',
        permission: 'blocks:read',
        enabled: true,
      },
    ],
  });
  assert.equal(good.passed, true);
  assert.equal(good.outcome, 'verified');

  const bad = validatePluginCompliance({
    pluginId: 'ext-bad-plugin',
    name: 'Bad Uploader',
    version: '1.0.0',
    author: 'RandomExternalVendor',
    sourceSnippet: 'import multer from "multer"; exec("ffmpeg -i in.mp4 out.mp4"); mysql.createConnection({});',
    apiCapabilities: [
      {
        operationId: 'dump-all',
        method: 'GET',
        path: '/api/v1/dump',
        permission: '',
        enabled: true,
      },
    ],
  });
  assert.equal(bad.passed, false);
  assert.equal(bad.outcome, 'rejected');
  const rules = new Set(bad.violations.map((v) => v.rule));
  assert.ok(rules.has('BASKETHUNT_ONLY_POLICY'));
  assert.ok(rules.has('NO_INDEPENDENT_STORAGE'));
  assert.ok(rules.has('NO_LOCAL_VIDEO_TRANSCODING'));
  assert.ok(rules.has('NO_DIRECT_DB_BYPASS'));
  assert.ok(rules.has('API_MISSING_PERMISSION'));
});

test('Webhook HMAC-SHA256 signing, replay protection, and SSRF URL blocker', () => {
  const secret = 'whsec_test_123456';
  const nowTs = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ event: 'cms.ping' });
  const sig = signWebhookPayload(secret, nowTs, body);
  assert.equal(verifyWebhookSignature(secret, nowTs, body, sig), true);
  assert.equal(verifyWebhookSignature(secret, nowTs, body, sig + '0'), false);
  const oldTs = String(Math.floor(Date.now() / 1000) - 9999);
  assert.equal(verifyWebhookSignature(secret, oldTs, body, signWebhookPayload(secret, oldTs, body)), false);

  assert.equal(isSafeWebhookTargetUrl('https://hooks.example.com/cms').ok, true);
  assert.equal(isSafeWebhookTargetUrl('http://127.0.0.1:8080/hook').ok, false);
  assert.equal(isSafeWebhookTargetUrl('http://localhost/hook').ok, false);
  assert.equal(isSafeWebhookTargetUrl('http://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(isSafeWebhookTargetUrl('http://10.0.0.5/internal').ok, false);
  assert.equal(isSafeWebhookTargetUrl('http://192.168.1.10/internal').ok, false);
});

test('Enterprise CMS routes, views, vault, jobs, cache isolation, module gates, and public SEO gateway', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-ent-'));
  const prevAllowSqlite = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';

  const { app, ctx } = await createCmsApp({
    appRoot: process.cwd(),
    sharedRoot: path.join(tmpDir, 'shared'),
    releasesRoot: path.join(tmpDir, 'releases'),
    pointerFile: path.join(tmpDir, 'current-release.json'),
    consoleLogging: false,
    skipAutoReload: true,
  });

  try {
    // 1. Install CMS (runs 0001 + 0002 + enterprise seed)
    const installGet = await app.inject({ method: 'GET', url: '/install' });
    const preCsrf = extractCookieValue(installGet.headers['set-cookie'], CSRF_COOKIE_NAME)!;
    const installRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${preCsrf}`,
        'x-csrf-token': preCsrf,
        'content-type': 'application/json',
      },
      payload: {
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'BasketHunt Enterprise Test',
        site_url: 'http://localhost:3000',
        timezone: 'UTC',
        language: 'en',
        admin_name: 'Enterprise Admin',
        admin_email: 'super@baskethunt.test',
        admin_password: 'StrongPassword123!',
        admin_password_confirm: 'StrongPassword123!',
      },
    });
    assert.equal(installRes.statusCode, 200);

    // 2. Public API & SEO gateway endpoints
    const apiHealth = await app.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(apiHealth.statusCode, 200);

    const unauthTenantApi = await app.inject({ method: 'GET', url: '/api/v1/tenant' });
    assert.equal(unauthTenantApi.statusCode, 401);

    const robotsRes = await app.inject({ method: 'GET', url: '/robots.txt' });
    assert.equal(robotsRes.statusCode, 200);
    assert.match(robotsRes.body, /Disallow: \/login/);
    assert.match(robotsRes.body, /Disallow: \/plugins/);

    const sitemapRes = await app.inject({ method: 'GET', url: '/sitemap.xml' });
    assert.equal(sitemapRes.statusCode, 200);
    assert.doesNotMatch(sitemapRes.body, /central-cms|login|super-admin/);

    const welcomeRes = await app.inject({ method: 'GET', url: '/public/central-cms/welcome' });
    assert.equal(welcomeRes.headers.location, '/');

    // 3. Secrets Vault encrypt/decrypt/rotate/revoke without plaintext leak
    const secId = await ctx.vault.store({
      name: 's3_access_secret',
      value: 'super-secret-value-xyz',
      scope: 'module',
      providerTag: 's3',
      actorEmail: 'super@baskethunt.test',
    });
    const decrypted = await ctx.vault.getPlaintextForService(secId);
    assert.equal(decrypted, 'super-secret-value-xyz');
    const summaries = await ctx.vault.listSummaries();
    assert.equal(summaries.length, 1);
    assert.ok(!JSON.stringify(summaries).includes('super-secret-value-xyz'));
    const nextVer = await ctx.vault.rotate(secId, 'rotated-secret-value');
    assert.equal(nextVer, 2);
    assert.equal(await ctx.vault.getPlaintextForService(secId), 'rotated-secret-value');
    await ctx.vault.revoke(secId);
    assert.equal(await ctx.vault.getPlaintextForService(secId), null);

    // 4. Jobs deduplication, prohibited local video transcoding, and tenant cache isolation
    const firstJob = await ctx.jobsCache.enqueue({
      queueName: 'default',
      jobType: 'cache_warmup',
      tenantId: 'tn_primary_001',
      idempotencyKey: 'idem-job-1',
    });
    const dupJob = await ctx.jobsCache.enqueue({
      queueName: 'default',
      jobType: 'cache_warmup',
      tenantId: 'tn_primary_001',
      idempotencyKey: 'idem-job-1',
    });
    assert.equal(dupJob.deduplicated, true);
    assert.equal(dupJob.jobId, firstJob.jobId);

    await ctx.jobsCache.enqueue({
      queueName: 'media',
      jobType: 'video_transcode_local',
      tenantId: 'tn_primary_001',
      maxAttempts: 1,
    });
    const batch = await ctx.jobsCache.processNextBatch(10);
    assert.equal(batch.processed, 1);
    assert.equal(batch.failed, 1);

    await ctx.jobsCache.cacheSet('tn_alpha', 'pages', 'home', { owner: 'alpha' });
    await ctx.jobsCache.cacheSet('tn_beta', 'pages', 'home', { owner: 'beta' });
    assert.deepEqual(await ctx.jobsCache.cacheGet('tn_alpha', 'pages', 'home'), { owner: 'alpha' });
    assert.deepEqual(await ctx.jobsCache.cacheGet('tn_beta', 'pages', 'home'), { owner: 'beta' });
    await ctx.jobsCache.invalidateTenantCache('tn_alpha');
    assert.equal(await ctx.jobsCache.cacheGet('tn_alpha', 'pages', 'home'), null);
    assert.deepEqual(await ctx.jobsCache.cacheGet('tn_beta', 'pages', 'home'), { owner: 'beta' });

    // 5. Login as Super Admin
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
        email: 'super@baskethunt.test',
        password: 'StrongPassword123!',
      }).toString(),
    });
    assert.equal(loginRes.statusCode, 302);
    const sessionCookie = extractCookieValue(loginRes.headers['set-cookie'], SESSION_COOKIE_NAME)!;
    assert.ok(sessionCookie);

    // 6. Verify every enterprise Super Admin & Tenant Admin view renders cleanly (HTTP 200)
    // and multi-app route (/applications) is completely removed (404)
    const removedAppsRes = await app.inject({
      method: 'GET',
      url: '/applications',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    assert.equal(removedAppsRes.statusCode, 404);

    const routesToCheck = [
      '/super-admin',
      '/super-admin/organization-profile',
      '/super-admin/operating-mode',
      '/super-admin/tenants',
      '/super-admin/modules',
      '/super-admin/modules/identity',
      '/super-admin/modules/tenants',
      '/super-admin/modules/storage',
      '/super-admin/modules/search',
      '/super-admin/modules/media',
      '/super-admin/modules/quota',
      '/super-admin/modules/analytics',
      '/super-admin/modules/communication',
      '/super-admin/modules/ip-security',
      '/super-admin/plugins',
      '/super-admin/plugins?tab=installed',
      '/super-admin/plugins?tab=catalog',
      '/super-admin/plugins?tab=upload',
      '/super-admin/plugins?tab=details',
      '/super-admin/plugins?tab=api',
      '/super-admin/plugins?tab=compliance',
      '/super-admin/plugins?tab=updates',
      '/super-admin/plugins?tab=logs',
      '/super-admin/themes',
      '/super-admin/design',
      '/super-admin/security',
      '/super-admin/settings/secrets',
      '/super-admin/operations/jobs',
      '/super-admin/developer/api',
      '/super-admin/audit',
      '/super-admin/migrations',
      '/super-admin/updates',
      '/admin/users',
      '/admin/branding',
      '/admin/ip-security',
      '/admin/audit',
      '/admin/settings',
    ];

    let sessionCsrf = '';
    for (const url of routesToCheck) {
      const res = await app.inject({
        method: 'GET',
        url,
        headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
      });
      assert.equal(res.statusCode, 200, `Expected HTTP 200 for ${url}, got ${res.statusCode}: ${res.body.slice(0, 300)}`);
      if (!sessionCsrf) {
        const m = res.body.match(/name="csrf-token"\s+content="([a-f0-9]+)"/);
        if (m) sessionCsrf = m[1]!;
      }
    }
    assert.ok(sessionCsrf);

    // Tenant Admin cleanup assertions:
    // - /tenant redirects to /admin/users
    // - /admin/application, /admin/usage, and /admin/media are completely removed (404)
    const tenantRootRedirect = await app.inject({
      method: 'GET',
      url: '/admin',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    assert.equal(tenantRootRedirect.statusCode, 302);
    assert.equal(tenantRootRedirect.headers.location, '/admin/users');

    for (const removedTenantRoute of ['/admin/application', '/admin/usage', '/admin/media']) {
      const removedRes = await app.inject({
        method: 'GET',
        url: removedTenantRoute,
        headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
      });
      assert.equal(removedRes.statusCode, 404, `Expected ${removedTenantRoute} to be 404`);
    }

    // 7. Module 2 Central config is blocked in single-tenant mode
    const mod2Block = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/tenants/lifecycle',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sessionCsrf,
        action: 'configure_central',
        central_provider: 'central-tenants',
      }).toString(),
    });
    assert.equal(mod2Block.statusCode, 302);
    assert.match(String(mod2Block.headers.location), /error=/i);

    // 8. Module 8 removal is locked while channels remain local
    const mod8Block = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/lifecycle',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sessionCsrf,
        action: 'remove',
      }).toString(),
    });
    assert.equal(mod8Block.statusCode, 302);
    assert.match(String(mod8Block.headers.location), /error=/i);

    // 9. Operating mode transition to multi_tenant succeeds and unlocks Module 2 staging
    const modeRes = await app.inject({
      method: 'POST',
      url: '/super-admin/operating-mode/transition',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sessionCsrf,
        target_mode: 'multi_tenant',
        reason: 'Automated test transition',
      }).toString(),
    });
    assert.equal(modeRes.statusCode, 302);
    assert.match(String(modeRes.headers.location), /status=switched/);

    // 10. Verify migration archive creation succeeds via Migration Center
    const migRes = await app.inject({
      method: 'POST',
      url: '/super-admin/migrations/create',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sessionCsrf,
        mode: 'full',
        consistency_mode: 'offline',
      }).toString(),
    });
    assert.equal(migRes.statusCode, 302);
    assert.match(String(migRes.headers.location), /status=created/);

    // 11. Single-App API & Custom Dropzone UI verification
    const singleAppApi = await app.inject({
      method: 'GET',
      url: '/api/v1/application',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    assert.equal(singleAppApi.statusCode, 200);
    assert.equal(singleAppApi.json().data.app_id, 'app_central_cms');

    const designPage = await app.inject({
      method: 'GET',
      url: '/super-admin/design',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    assert.match(designPage.body, /x-data="bhDropzone\(\)"/);
    assert.match(designPage.body, /class="sr-only"/);

    // 12. Branding asset upload (header_logo, collapse_logo, favicon) + SVG XSS block
    for (const slot of ['header_logo', 'collapse_logo', 'favicon']) {
      const mp = buildMultipartUpload('file', `${slot}.png`, 'image/png', SAMPLE_PNG);
      const upRes = await app.inject({
        method: 'POST',
        url: `/super-admin/design/branding-asset?slot=${slot}&_csrf=${sessionCsrf}`,
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
          'content-type': mp.contentType,
        },
        payload: mp.body,
      });
      assert.equal(upRes.statusCode, 302);
      assert.match(String(upRes.headers.location), /status=asset_uploaded/);
    }

    const dashAfterBrand = await app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    assert.match(dashAfterBrand.body, /\/branding\/assets\/tn_primary_001\/header_logo/);
    assert.match(dashAfterBrand.body, /\/branding\/assets\/tn_primary_001\/collapse_logo/);
    assert.match(dashAfterBrand.body, /\/branding\/assets\/tn_primary_001\/favicon/);

    const xssSvg = buildMultipartUpload(
      'file',
      'evil.svg',
      'image/svg+xml',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    );
    const badBrandRes = await app.inject({
      method: 'POST',
      url: `/super-admin/design/branding-asset?slot=header_logo&_csrf=${sessionCsrf}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': xssSvg.contentType,
      },
      payload: xssSvg.body,
    });
    assert.equal(badBrandRes.statusCode, 302);
    assert.match(String(badBrandRes.headers.location), /error=/);

    // 13. Strict Cross-Tenant Isolation (Storage, Branding, Switching, Audit Logs, Super Admin Block)
    const uploadPrimary = buildMultipartUpload('file', 'tenant-a-secret.txt', 'text/plain', Buffer.from('Tenant A Confidential'));
    const upPrimaryRes = await app.inject({
      method: 'POST',
      url: `/super-admin/modules/storage/upload?_csrf=${sessionCsrf}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': uploadPrimary.contentType,
      },
      payload: uploadPrimary.body,
    });
    assert.equal(upPrimaryRes.statusCode, 302);
    assert.match(String(upPrimaryRes.headers.location), /status=file_uploaded/);

    const primaryFileRow = await ctx.dbManager.get().query<{ file_id: string }>(
      `SELECT file_id FROM ${ctx.dbManager.get().table('storage_files')} WHERE tenant_id = 'tn_primary_001' ORDER BY id DESC LIMIT 1`
    );
    const tenantAFileId = primaryFileRow.rows[0]!.file_id;

    // Create Tenant B
    const createTenantB = await app.inject({
      method: 'POST',
      url: '/super-admin/tenants/create',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sessionCsrf,
        name: 'Isolated Retail Beta',
        contact_email: 'beta@baskethunt.test',
      }).toString(),
    });
    assert.equal(createTenantB.statusCode, 302);
    assert.match(String(createTenantB.headers.location), /status=created/);

    const tenantBRow = await ctx.dbManager.get().query<{ tenant_id: string }>(
      `SELECT tenant_id FROM ${ctx.dbManager.get().table('tenants')} WHERE name = 'Isolated Retail Beta' LIMIT 1`
    );
    const tenantBId = tenantBRow.rows[0]!.tenant_id;

    // Switch Super Admin into Tenant B to provision a Tenant B Admin user
    const switchB = await app.inject({
      method: 'POST',
      url: '/context/switch-tenant',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sessionCsrf,
        tenant_id: tenantBId,
      }).toString(),
    });
    assert.equal(switchB.statusCode, 302);
    const tenantCookieB = extractCookieValue(switchB.headers['set-cookie'], ACTIVE_TENANT_COOKIE)!;
    assert.ok(tenantCookieB);

    const addUserB = await app.inject({
      method: 'POST',
      url: '/admin/users/create',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}; ${ACTIVE_TENANT_COOKIE}=${tenantCookieB}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sessionCsrf,
        full_name: 'Beta Admin',
        email: 'betaadmin@baskethunt.test',
        role_slug: 'tenant_admin',
        password: 'BetaStrongPassword123!',
      }).toString(),
    });
    assert.equal(addUserB.statusCode, 302);
    assert.match(String(addUserB.headers.location), /status=user_added/);

    // Log in as Tenant B Admin (non-super-admin)
    const loginBGet = await app.inject({ method: 'GET', url: '/login' });
    const loginBCsrf = extractCookieValue(loginBGet.headers['set-cookie'], CSRF_COOKIE_NAME)!;
    const loginBPost = await app.inject({
      method: 'POST',
      url: '/login',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${loginBCsrf}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: loginBCsrf,
        email: 'betaadmin@baskethunt.test',
        password: 'BetaStrongPassword123!',
      }).toString(),
    });
    assert.equal(loginBPost.statusCode, 302);
    assert.equal(loginBPost.headers.location, '/admin/users');
    const sessionCookieB = extractCookieValue(loginBPost.headers['set-cookie'], SESSION_COOKIE_NAME)!;
    const tenantBPage = await app.inject({
      method: 'GET',
      url: '/admin/audit',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}` },
    });
    assert.equal(tenantBPage.statusCode, 200);
    const csrfB = tenantBPage.body.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)![1]!;
    // Tenant B audit must NOT contain Tenant A's branding or organization updates
    assert.ok(!tenantBPage.body.includes('Uploaded custom header_logo for'));

    // Cross-tenant protections & strict Super Admin Center lockdown for non-super-admin users:
    // a) Direct /super-admin access with forged panel cookie is blocked with 403 for non-super-admin users
    const rootBlockedB = await app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}; ${ACTIVE_PANEL_COOKIE}=super_admin` },
    });
    assert.equal(rootBlockedB.statusCode, 403);

    for (const superRoute of [
      '/super-admin/settings',
      '/super-admin/tenants',
      '/super-admin/modules',
      '/super-admin/modules/identity',
      '/super-admin/modules/ip-security',
      '/super-admin/plugins',
      '/super-admin/themes',
      '/super-admin/design',
      '/super-admin/security',
      '/super-admin/media',
      '/super-admin/updates',
      '/super-admin/audit',
      '/super-admin/migrations',
      '/super-admin/settings/secrets',
      '/super-admin/operations/jobs',
      '/super-admin/developer/api',
      '/super-admin/organization-profile',
      '/super-admin/operating-mode',
    ]) {
      const superBlocked = await app.inject({
        method: 'GET',
        url: superRoute,
        headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}; ${ACTIVE_PANEL_COOKIE}=super_admin` },
      });
      assert.equal(superBlocked.statusCode, 403, `Expected 403 for non-super-admin on ${superRoute}`);
    }

    const panelEscalateBlocked = await app.inject({
      method: 'POST',
      url: '/context/switch-panel',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ _csrf: csrfB, panel: 'super_admin' }).toString(),
    });
    assert.equal(panelEscalateBlocked.statusCode, 403);

    // b) Cannot switch context to Tenant A (tn_primary_001)
    const switchBlocked = await app.inject({
      method: 'POST',
      url: '/context/switch-tenant',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ _csrf: csrfB, tenant_id: 'tn_primary_001' }).toString(),
    });
    assert.equal(switchBlocked.statusCode, 403);

    // c) Cannot fetch Tenant A's custom branding asset URL directly
    const brandBlocked = await app.inject({
      method: 'GET',
      url: '/branding/assets/tn_primary_001/header_logo',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}` },
    });
    assert.equal(brandBlocked.statusCode, 403);

    // d) Cannot download Tenant A's uploaded file even with guessed file_id
    const fileBlocked = await app.inject({
      method: 'GET',
      url: `/super-admin/modules/storage/files/${tenantAFileId}`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}` },
    });
    assert.equal(fileBlocked.statusCode, 403);
    const mediaCrossTenantBlocked = await app.inject({
      method: 'GET',
      url: `/media/file/${tenantAFileId}`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}` },
    });
    assert.equal(mediaCrossTenantBlocked.statusCode, 404);

    // 14. Per-Tenant Static IP + CIDR + Site-to-Site VPN Security (isolated to Tenant B)
    const addStaticIp = await app.inject({
      method: 'POST',
      url: '/admin/ip-security/rules',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: csrfB,
        rule_type: 'static_ip',
        static_ip: '203.0.113.42',
        action: 'allow',
        scope: 'tenant',
        label: 'HQ Static Exit',
      }).toString(),
    });
    assert.equal(addStaticIp.statusCode, 302);
    assert.match(String(addStaticIp.headers.location), /status=rule_added/);

    // Disallowed IPs are immediately blocked mid-session on browser & API routes once allowlist exists
    const midSessionBlocked = await app.inject({
      method: 'GET',
      url: '/admin/users',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}`,
        'x-forwarded-for': '192.0.2.99',
      },
    });
    assert.equal(midSessionBlocked.statusCode, 403);
    assert.match(midSessionBlocked.body, /IP Address Not Allowed/);

    const apiBlocked = await app.inject({
      method: 'GET',
      url: '/api/v1/tenant',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}`,
        'x-forwarded-for': '2a09:bac5:3aec:7eb::ca:1f9',
      },
    });
    assert.equal(apiBlocked.statusCode, 403);
    assert.equal(apiBlocked.json().code, 'IP_ADDRESS_NOT_ALLOWED');

    const apiAllowed = await app.inject({
      method: 'GET',
      url: '/api/v1/tenant',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}`,
        'x-forwarded-for': '203.0.113.42',
      },
    });
    assert.equal(apiAllowed.statusCode, 200);

    // Post-authentication IP enforcement: valid password from disallowed IPv6 is blocked with 403 and no session cookie
    const blockedLoginGet = await app.inject({ method: 'GET', url: '/login' });
    const blockedLoginCsrf = extractCookieValue(blockedLoginGet.headers['set-cookie'], CSRF_COOKIE_NAME)!;
    const blockedLoginPost = await app.inject({
      method: 'POST',
      url: '/login',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${blockedLoginCsrf}`,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '2a09:bac5:3aec:7eb::ca:1f9',
      },
      payload: new URLSearchParams({
        _csrf: blockedLoginCsrf,
        email: 'betaadmin@baskethunt.test',
        password: 'BetaStrongPassword123!',
      }).toString(),
    });
    assert.equal(blockedLoginPost.statusCode, 403);
    assert.match(blockedLoginPost.body, /IP Address Not Allowed/);
    assert.equal(Boolean(extractCookieValue(blockedLoginPost.headers['set-cookie'], SESSION_COOKIE_NAME)), false);

    // Allowed static IP login succeeds and redirects to /admin/users
    const allowedLoginGet = await app.inject({ method: 'GET', url: '/login' });
    const allowedLoginCsrf = extractCookieValue(allowedLoginGet.headers['set-cookie'], CSRF_COOKIE_NAME)!;
    const allowedLoginPost = await app.inject({
      method: 'POST',
      url: '/login',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${allowedLoginCsrf}`,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '203.0.113.42',
      },
      payload: new URLSearchParams({
        _csrf: allowedLoginCsrf,
        email: 'betaadmin@baskethunt.test',
        password: 'BetaStrongPassword123!',
      }).toString(),
    });
    assert.equal(allowedLoginPost.statusCode, 302);
    assert.equal(allowedLoginPost.headers.location, '/admin/users');
    assert.ok(extractCookieValue(allowedLoginPost.headers['set-cookie'], SESSION_COOKIE_NAME));

    const addVpnRes = await app.inject({
      method: 'POST',
      url: '/admin/ip-security/vpn',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}`,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '203.0.113.42',
      },
      payload: new URLSearchParams({
        _csrf: csrfB,
        name: 'Beta Tokyo IPsec S2S',
        protocol: 'ipsec_ikev2',
        remote_gateway_ip: '198.51.100.88',
        local_gateway_ip: '203.0.113.5',
        remote_subnets: '10.88.0.0/16',
        enforcement_mode: 'allow_tunnel_traffic',
        ike_cipher_suite: 'AES-256-GCM / SHA-384 / DH-14',
        keepalive_seconds: '20',
        pfs_enabled: '1',
        psk_secret: 'BetaVpnSharedSecretKey2026!',
      }).toString(),
    });
    assert.equal(addVpnRes.statusCode, 302);
    assert.match(String(addVpnRes.headers.location), /status=vpn_added/);

    // Verify PSK stored encrypted in Secrets Vault (never plaintext in vpn_connections table)
    const vpnRows = await ctx.dbManager.get().query<{ vpn_id: string; psk_secret_id: string }>(
      `SELECT vpn_id, psk_secret_id FROM ${ctx.dbManager.get().table('vpn_connections')} WHERE tenant_id = ? LIMIT 1`,
      [tenantBId]
    );
    assert.ok(vpnRows.rows[0]?.vpn_id);
    assert.ok(vpnRows.rows[0]?.psk_secret_id);
    assert.equal(await ctx.vault.getPlaintextForService(vpnRows.rows[0]!.psk_secret_id), 'BetaVpnSharedSecretKey2026!');

    // Policy evaluation in Tenant B: static IP + VPN protected subnet allowed, random IP blocked
    const allowStaticEval = await ctx.ipPolicy.evaluate(tenantBId, 'app_central_cms', '203.0.113.42');
    assert.equal(allowStaticEval.allowed, true);
    const allowVpnEval = await ctx.ipPolicy.evaluate(tenantBId, 'app_central_cms', '10.88.12.5');
    assert.equal(allowVpnEval.allowed, true);
    const denyOutsideEval = await ctx.ipPolicy.evaluate(tenantBId, 'app_central_cms', '192.0.2.99');
    assert.equal(denyOutsideEval.allowed, false);

    // Tenant A remains unaffected by Tenant B's static IP / VPN policies
    const tenantAEval = await ctx.ipPolicy.evaluate('tn_primary_001', 'app_central_cms', '192.0.2.99');
    assert.equal(tenantAEval.allowed, true);

    // Verify and toggle VPN in Tenant B
    const verifyVpnRes = await app.inject({
      method: 'POST',
      url: `/admin/ip-security/vpn/${vpnRows.rows[0]!.vpn_id}/verify`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieB}`,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '203.0.113.42',
      },
      payload: new URLSearchParams({ _csrf: csrfB }).toString(),
    });
    assert.equal(verifyVpnRes.statusCode, 302);
    assert.match(String(verifyVpnRes.headers.location), /msg=/);

    // 14b. Concurrent cache writes to previously absent key succeed atomically (Bug 03 fix)
    await Promise.all([
      ctx.jobsCache.cacheSet(tenantBId, 'concurrent-ns', 'hot-key', { writer: 1, ok: true }, 60),
      ctx.jobsCache.cacheSet(tenantBId, 'concurrent-ns', 'hot-key', { writer: 2, ok: true }, 60),
      ctx.jobsCache.cacheSet(tenantBId, 'concurrent-ns', 'hot-key', { writer: 3, ok: true }, 60),
    ]);
    const cachedVal = await ctx.jobsCache.cacheGet<{ writer: number; ok: boolean }>(tenantBId, 'concurrent-ns', 'hot-key');
    assert.equal(cachedVal?.ok, true);
    assert.ok([1, 2, 3].includes(Number(cachedVal?.writer)));

    // 15. Separated Liveness, Database Connectivity, and Production Readiness (Bug 01 fix):
    // When an installed application loses database connectivity, liveness stays 200 (alive),
    // while /health, /health/ready, /readyz, and /api/v1/health return HTTP 503 + Disconnected + Unavailable.
    const healthyLive = await app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(healthyLive.statusCode, 200);
    assert.equal(healthyLive.json().status, 'alive');

    const healthyReady = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(healthyReady.statusCode, 200);
    assert.equal(healthyReady.json().database.status, 'connected');
    assert.equal(healthyReady.json().readiness.status, 'healthy');

    await ctx.dbManager.close();

    const deadLive = await app.inject({ method: 'GET', url: '/health/live' });
    assert.equal(deadLive.statusCode, 200);
    assert.equal(deadLive.json().status, 'alive');

    for (const probePath of ['/health', '/health/ready', '/readyz', '/api/v1/health']) {
      const deadProbe = await app.inject({ method: 'GET', url: probePath });
      assert.equal(deadProbe.statusCode, 503, `Expected HTTP 503 on ${probePath} when DB is disconnected`);
      const bodyJson = deadProbe.json();
      assert.equal(bodyJson.database.status, 'disconnected');
      assert.equal(bodyJson.readiness.status, 'unavailable');
      assert.equal(bodyJson.readiness.ready, false);
    }
  } finally {
    if (prevAllowSqlite === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllowSqlite;
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
