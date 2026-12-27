import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { CmsLogger } from '../src/core/logger.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';
import {
  getSettingValue,
  invalidateBrandingCache,
  setSettingValue,
} from '../src/enterprise/enterprise-context.js';

test('Phase 3: CmsLogger bounded tail reader returns newest entries from large log files without full-file reads', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-log-tail-'));
  try {
    const logger = new CmsLogger(logsDir, 'info', false);
    const logPath = logger.getLogFilePath();
    // Write >400 KB of log lines so tail reader (256 KB window) must skip earlier bytes cleanly
    const chunk = Array.from({ length: 2000 }, (_, i) =>
      JSON.stringify({ ts: '2026-12-28T00:00:00.000Z', level: 'info', scope: 'bench', message: `old-entry-${i}-` + 'x'.repeat(160) })
    ).join('\n') + '\n';
    fs.writeFileSync(logPath, chunk);
    logger.info('tail', 'newest-entry-1');
    logger.warn('tail', 'newest-entry-2');

    const syncEntries = logger.readRecent(2);
    assert.equal(syncEntries.length, 2);
    assert.equal(syncEntries[0]?.message, 'newest-entry-2');
    assert.equal(syncEntries[1]?.message, 'newest-entry-1');

    const asyncEntries = await logger.readRecentAsync(2);
    assert.equal(asyncEntries.length, 2);
    assert.equal(asyncEntries[0]?.message, 'newest-entry-2');
    assert.equal(asyncEntries[1]?.message, 'newest-entry-1');
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('Phase 3: Safe caching invalidates on mutation and never caches stale permissions, revoked sessions, or cross-tenant access', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_DISABLE_IMAGE_BACKFILL = 'true';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-phase3-sec-'));
  for (const dir of ['views', 'public', 'migrations', 'bootstrap', 'scripts', 'deploy']) {
    if (fs.existsSync(dir)) fs.cpSync(dir, path.join(root, dir), { recursive: true });
  }

  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });
  await ctx.installerService.executeInstall({
    db: { driver: 'sqlite', prefix: 'bh_' },
    site: { siteName: 'Phase 3 Sec CMS', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
    admin: { fullName: 'Super Admin', email: 'super@sec.local', password: 'StrongPassword123!', confirmPassword: 'StrongPassword123!' },
  });

  const db = ctx.dbManager.get();
  const nowIso = new Date().toISOString();
  await db.query(
    `INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, is_primary, contact_email, created_at, updated_at) VALUES (?, ?, ?, 'active', 0, ?, ?, ?)`,
    ['tenant-sec-2', 'Second Org', 'second-org', 'sec2@sec.local', nowIso, nowIso]
  );

  // Create a second user with tenant_admin role
  const { hashPassword } = await import('../src/auth/password.js');
  const pwHash = await hashPassword('TenantPass123!');
  await db.query(
    `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
    ['tenant@sec.local', 'Tenant User', pwHash, nowIso, nowIso]
  );
  const tenantAdminRow = (await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = ?`, ['tenant@sec.local'])).rows[0]!;
  await db.query(
    `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at) VALUES (?, ?, 'tenant_admin', 'active', ?)`,
    ['tenant-sec-2', tenantAdminRow.id, nowIso]
  );

  const superSession = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
  const tenantSession = await ctx.sessions.create({ adminId: tenantAdminRow.id, ipAddress: '127.0.0.1', userAgent: 'test' });

  try {
    // 1. Settings cache invalidates immediately upon setSettingValue
    await setSettingValue(ctx, 'site_tagline_test', 'v1', 'general');
    assert.equal(await getSettingValue(ctx, 'site_tagline_test', ''), 'v1');
    await setSettingValue(ctx, 'site_tagline_test', 'v2', 'general');
    assert.equal(await getSettingValue(ctx, 'site_tagline_test', ''), 'v2');
    invalidateBrandingCache();

    // 2. Tenant admin cannot access /super-admin (never leaked via shared cache)
    const saAsTenant = await app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tenantSession.rawToken}` },
    });
    assert.ok(saAsTenant.statusCode === 403 || saAsTenant.statusCode === 302, `Expected 403 or 302, got ${saAsTenant.statusCode}`);

    // 3. Super admin CAN access /super-admin
    const saAsSuper = await app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${superSession.rawToken}` },
    });
    assert.equal(saAsSuper.statusCode, 200);

    // 4. Session revocation takes immediate effect
    await ctx.sessions.revokeByHash(tenantSession.sessionIdHash);
    const afterRevoke = await app.inject({
      method: 'GET',
      url: '/admin/users',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${tenantSession.rawToken}` },
    });
    assert.equal(afterRevoke.statusCode, 302);
    assert.equal(afterRevoke.headers.location, '/login');

    // 5. Account suspension takes immediate effect even with a valid session cookie
    const freshTenantSession = await ctx.sessions.create({ adminId: tenantAdminRow.id, ipAddress: '127.0.0.1', userAgent: 'test' });
    await db.query(`UPDATE ${db.table('administrators')} SET status = 'suspended' WHERE id = ?`, [tenantAdminRow.id]);
    const suspendedRes = await app.inject({
      method: 'GET',
      url: '/admin/users',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${freshTenantSession.rawToken}` },
    });
    assert.equal(suspendedRes.statusCode, 302);
    assert.equal(suspendedRes.headers.location, '/login');
    await db.query(`UPDATE ${db.table('administrators')} SET status = 'active' WHERE id = ?`, [tenantAdminRow.id]);

    // 6. Media JSON endpoint sanitizes internal storage fields & enforces tenant isolation
    const { MediaService } = await import('../src/enterprise/media-service.js');
    const mediaSvc = new MediaService(ctx);
    const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const sec2Item = await mediaSvc.uploadMedia({
      tenantId: 'tenant-sec-2',
      ownerEmail: 'sec2@sec.local',
      originalName: 'sec2-private.png',
      mimeType: 'image/png',
      buffer: png1x1,
      visibility: 'private',
      title: 'Sec2 Private Asset',
    });

    // Super admin viewing primary tenant cannot fetch tenant-sec-2 item via primary tenant scope
    const crossTenantMedia = await app.inject({
      method: 'GET',
      url: `/super-admin/media/item/${encodeURIComponent(sec2Item.file_id)}`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${superSession.rawToken}` },
    });
    assert.equal(crossTenantMedia.statusCode, 404);

    // Switching active tenant to tenant-sec-2 allows fetch and returns sanitized payload (no storage_ref/bucket/endpoint)
    const ownTenantMedia = await app.inject({
      method: 'GET',
      url: `/super-admin/media/item/${encodeURIComponent(sec2Item.file_id)}`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${superSession.rawToken}; bh_cms_tenant=tenant-sec-2` },
    });
    assert.equal(ownTenantMedia.statusCode, 200);
    const mediaJson = ownTenantMedia.json() as { ok: boolean; item: Record<string, unknown> };
    assert.equal(mediaJson.ok, true);
    assert.equal(mediaJson.item.file_id, sec2Item.file_id);
    assert.equal('storage_ref' in mediaJson.item, false, 'Internal storage_ref must not be exposed in modal JSON');
    assert.equal('bucket' in mediaJson.item, false, 'Internal bucket must not be exposed in modal JSON');

    // 7. Signed URLs: valid token works, wrong fileId rejected with 403
    const { signStorageDownloadToken } = await import('../src/enterprise/s3-storage-service.js');
    const signedToken = signStorageDownloadToken(ctx, sec2Item.file_id, 'tenant-sec-2', 60);
    const signedOk = await app.inject({ method: 'GET', url: `/media/signed/${encodeURIComponent(sec2Item.file_id)}?token=${encodeURIComponent(signedToken)}` });
    assert.equal(signedOk.statusCode, 200);
    const signedMismatch = await app.inject({ method: 'GET', url: `/media/signed/fil_wrong_id?token=${encodeURIComponent(signedToken)}` });
    assert.equal(signedMismatch.statusCode, 403);

    // 8. CSRF enforcement rejects POST without token
    const csrfReject = await app.inject({
      method: 'POST',
      url: `/super-admin/media/${encodeURIComponent(sec2Item.file_id)}/update`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${superSession.rawToken}; bh_cms_tenant=tenant-sec-2`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: 'title=Hacked',
    });
    assert.equal(csrfReject.statusCode, 403);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
