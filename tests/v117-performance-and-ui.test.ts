import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createCmsApp } from '../src/core/app-factory.js';
import { CMS_VERSION, SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { optimizeMediaItem, regenerateMissingVariants } from '../src/enterprise/image-optimizer.js';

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

async function createNoisyJpeg(width = 1600, height = 1066): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 3) {
    const px = i / 3;
    const x = px % width;
    const y = Math.floor(px / width);
    raw[i] = (x * 7 + y * 3 + ((x * y) % 97)) & 0xff;
    raw[i + 1] = (x * 5 + y * 11 + ((x ^ y) % 83)) & 0xff;
    raw[i + 2] = (x * 13 + y * 2 + ((x + y) % 71)) & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}

test('v1.1.7: JPEG to WebP optimization, avatar/thumbnail delivery, 304 ETag, tenant isolation, regeneration & failure fallback', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_DISABLE_IMAGE_BACKFILL = 'true';
  const root = createTempDir('bh-v117-media-');
  copyTemplateDirs(root);
  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });

  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Perf CMS', siteUrl: 'https://perf.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin One', email: 'admin@perf.local', password: 'StrongPassword123!', confirmPassword: 'StrongPassword123!' },
    });

    const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };
    const largeJpeg = await createNoisyJpeg(1600, 1066);
    assert.ok(largeJpeg.length > 500_000, 'Expected test JPEG > 500 KB');

    // 1. Upload avatar & media item
    const avatarItem = await ctx.media.uploadMedia({
      tenantId: 'tn_primary_001',
      ownerEmail: 'admin@perf.local',
      originalName: 'profile-pic.jpg',
      mimeType: 'image/jpeg',
      buffer: largeJpeg,
      sourceContext: 'avatar',
    });
    const db = ctx.dbManager.get();
    await db.query(
      `UPDATE ${db.table('administrators')} SET avatar_file_id = ?, avatar_ref = ?, updated_at = ? WHERE id = 1`,
      [avatarItem.file_id, avatarItem.file_id, new Date().toISOString()]
    );

    const mediaItem = await ctx.media.uploadMedia({
      tenantId: 'tn_primary_001',
      ownerEmail: 'admin@perf.local',
      originalName: 'hero-banner.jpg',
      mimeType: 'image/jpeg',
      buffer: largeJpeg,
      sourceContext: 'library',
    });

    // Trigger optimization explicitly and verify WebP variants
    const optAvatar = await optimizeMediaItem(ctx, avatarItem.file_id, 'tn_primary_001');
    assert.equal(optAvatar?.status, 'optimized');
    assert.ok(optAvatar?.variants.avatar_80, 'avatar_80 variant should exist');
    assert.ok(optAvatar!.variants.avatar_80!.bytes < 15 * 1024, `avatar_80 should be < 15 KB, got ${optAvatar!.variants.avatar_80!.bytes}`);

    const optMedia = await optimizeMediaItem(ctx, mediaItem.file_id, 'tn_primary_001');
    assert.equal(optMedia?.status, 'optimized');
    assert.ok(optMedia?.variants.grid_320, 'grid_320 variant should exist');
    assert.ok(optMedia!.variants.grid_320!.bytes < 50 * 1024, `grid_320 should be < 50 KB, got ${optMedia!.variants.grid_320!.bytes}`);

    // 2. HTTP delivery of avatar_80 and grid_320 + ETag 304
    const avRes = await app.inject({ method: 'GET', url: '/profile/avatar/1?variant=avatar_80', headers });
    assert.equal(avRes.statusCode, 200);
    assert.equal(avRes.headers['content-type'], 'image/webp');
    assert.ok(avRes.rawPayload.length < 15 * 1024);
    const avEtag = String(avRes.headers['etag'] || '');
    assert.ok(avEtag.length > 0);
    const av304 = await app.inject({
      method: 'GET',
      url: '/profile/avatar/1?variant=avatar_80',
      headers: { ...headers, 'if-none-match': avEtag },
    });
    assert.equal(av304.statusCode, 304);

    const thumbRes = await app.inject({
      method: 'GET',
      url: `/media/preview/${mediaItem.file_id}?variant=grid_320`,
      headers,
    });
    assert.equal(thumbRes.statusCode, 200);
    assert.equal(thumbRes.headers['content-type'], 'image/webp');
    assert.ok(thumbRes.rawPayload.length < 50 * 1024);

    // 3. Tenant isolation: second tenant admin cannot fetch ten_primary private media variant
    await db.query(
      `INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, is_primary, created_at, updated_at)
       VALUES ('ten_other', 'Other Tenant', 'other', 'active', 0, ?, ?)`,
      [new Date().toISOString(), new Date().toISOString()]
    );
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at)
       VALUES ('Tenant User', 'user@other.local', 'hash', 'tenant_admin', 'active', ?, ?)`,
      [new Date().toISOString(), new Date().toISOString()]
    );
    const admin2 = (await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = 'user@other.local'`)).rows[0]!;
    await db.query(
      `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
       VALUES ('ten_other', ?, 'tenant_admin', 'active', ?)`,
      [admin2.id, new Date().toISOString()]
    );
    const session2 = await ctx.sessions.create({ adminId: admin2.id, ipAddress: '127.0.0.1', userAgent: 'test' });
    const crossRes = await app.inject({
      method: 'GET',
      url: `/media/preview/${mediaItem.file_id}?variant=grid_320`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${session2.rawToken}` },
    });
    assert.equal(crossRes.statusCode, 404);

    // 4. Existing image regeneration (DB-cursor paginated batching + missing individual variant regeneration)
    await db.query(`DELETE FROM ${db.table('media_assets')} WHERE file_id = ?`, [mediaItem.file_id]);
    const regen = await regenerateMissingVariants(ctx, { tenantId: 'tn_primary_001', batchSize: 1 });
    assert.ok(regen.optimized >= 1);
    assert.ok(regen.nextCursorId > 0);

    // Delete one individual variant on disk and verify regenerateMissingVariants restores it
    const thumb150Path = path.join(ctx.paths.storageDir, 'media-variants', 'tn_primary_001', mediaItem.file_id, 'thumb_150.webp');
    assert.equal(fs.existsSync(thumb150Path), true);
    fs.unlinkSync(thumb150Path);
    const regenMissingVar = await regenerateMissingVariants(ctx, { tenantId: 'tn_primary_001', batchSize: 5 });
    assert.ok(regenMissingVar.optimized >= 1);
    assert.equal(fs.existsSync(thumb150Path), true);

    // 5. Failed conversion fallback (corrupted JPEG bytes) & protection against repeated reprocessing
    const corrupt = await ctx.media.uploadMedia({
      tenantId: 'tn_primary_001',
      ownerEmail: 'admin@perf.local',
      originalName: 'corrupt.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01, 0x02, 0x03]),
      sourceContext: 'library',
    });
    const failMeta = await optimizeMediaItem(ctx, corrupt.file_id, 'tn_primary_001');
    assert.equal(failMeta?.status, 'failed');
    assert.ok(failMeta?.failedChecksum);
    // Subsequent regeneration skips permanently invalid image with same checksum
    const regenAfterFail = await regenerateMissingVariants(ctx, { tenantId: 'tn_primary_001', batchSize: 5 });
    assert.equal(regenAfterFail.failed, 0);
    const fallbackRes = await app.inject({
      method: 'GET',
      url: `/media/preview/${corrupt.file_id}?variant=grid_320`,
      headers,
    });
    assert.equal(fallbackRes.statusCode, 200);
    assert.equal(fallbackRes.headers['content-type'], 'image/jpeg');

    // Second on-demand request for unchanged corrupted image skips Sharp (updatedAt unchanged)
    const beforeCorruptMeta = (
      await db.query<{ derivatives_json: string }>(`SELECT derivatives_json FROM ${db.table('media_assets')} WHERE file_id = ?`, [corrupt.file_id])
    ).rows[0]!.derivatives_json;
    const fallbackRes2 = await app.inject({
      method: 'GET',
      url: `/media/preview/${corrupt.file_id}?variant=thumb_150`,
      headers,
    });
    assert.equal(fallbackRes2.statusCode, 200);
    const afterCorruptMeta = (
      await db.query<{ derivatives_json: string }>(`SELECT derivatives_json FROM ${db.table('media_assets')} WHERE file_id = ?`, [corrupt.file_id])
    ).rows[0]!.derivatives_json;
    assert.equal(afterCorruptMeta, beforeCorruptMeta, 'Unchanged failed image should not be reprocessed on demand');

    // Manual retry (force: true) DOES re-attempt processing
    await new Promise((r) => setTimeout(r, 10));
    const retryMeta = await optimizeMediaItem(ctx, corrupt.file_id, 'tn_primary_001', { force: true });
    assert.equal(retryMeta?.status, 'failed');
    assert.notEqual(retryMeta?.updatedAt, JSON.parse(beforeCorruptMeta).updatedAt);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.7: Update Center reconciles activated/100% state cleanly and requires strict build/release verification', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_DISABLE_IMAGE_BACKFILL = 'true';
  const root = createTempDir('bh-v117-upd-');
  copyTemplateDirs(root);
  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });

  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Upd CMS', siteUrl: 'https://upd.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin', email: 'admin@upd.local', password: 'StrongPassword123!', confirmPassword: 'StrongPassword123!' },
    });
    const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };

    const stateFile = path.join(ctx.paths.updateStateDir, 'git-update-state.json');
    const actFile = path.join(ctx.paths.updateStateDir, 'activation.json');
    const buildInfoFile = path.join(root, 'BUILD-INFO.json');
    const pointerFile = ctx.paths.pointerFile;
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.mkdirSync(path.dirname(pointerFile), { recursive: true });

    const commitSha = 'a'.repeat(40);
    const releaseId = `${CMS_VERSION}-b20261227000000.aaaaaaaa`;

    // 1. Missing BUILD-INFO.json even when current-release.json pointer is valid -> provenance=fallback_config & Update verification pending
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ ...ctx.gitReleaseService.getState(), downloadStage: 'activated', downloadProgress: 100, availableVersion: CMS_VERSION, lastCheckStatus: 'up_to_date' }, null, 2)
    );
    fs.writeFileSync(actFile, JSON.stringify({ status: 'completed', release: releaseId, commit: commitSha }));
    fs.writeFileSync(
      pointerFile,
      JSON.stringify(
        {
          activeVersion: releaseId,
          previousVersion: '1.1.6',
          productionCommitSha: commitSha,
          sourceCommitSha: commitSha,
          updatedAt: new Date().toISOString(),
          updatedBy: 'test',
        },
        null,
        2
      )
    );
    const missingBi = ctx.gitReleaseService.getCurrentBuildInfo();
    assert.equal(missingBi.buildInfoValid, false);
    assert.equal(missingBi.buildInfoStatus, 'missing');
    assert.equal(missingBi.provenance, 'fallback_config');
    const rMissingMeta = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.equal(rMissingMeta.statusCode, 200);
    assert.match(rMissingMeta.body, /Update verification pending/);
    assert.doesNotMatch(rMissingMeta.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}`));

    // 1b. Corrupted BUILD-INFO.json -> buildInfoStatus='corrupted' & Update verification pending
    fs.writeFileSync(buildInfoFile, '{corrupted-json');
    const corruptBi = ctx.gitReleaseService.getCurrentBuildInfo();
    assert.equal(corruptBi.buildInfoValid, false);
    assert.equal(corruptBi.buildInfoStatus, 'corrupted');
    assert.equal(corruptBi.provenance, 'fallback_config');
    const rCorruptMeta = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.match(rCorruptMeta.body, /Update verification pending/);
    assert.doesNotMatch(rCorruptMeta.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}`));

    // 2. Valid BUILD-INFO.json + matching current-release.json -> verified complete & progress panel hidden
    fs.writeFileSync(
      buildInfoFile,
      JSON.stringify({ product: 'baskethunt-cms', version: CMS_VERSION, commitSha, buildTimestampUtc: new Date().toISOString() }, null, 2)
    );
    const validBi = ctx.gitReleaseService.getCurrentBuildInfo();
    assert.equal(validBi.buildInfoValid, true);
    assert.equal(validBi.buildInfoStatus, 'valid');
    assert.equal(validBi.provenance, 'build_info');
    const res = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.equal(res.statusCode, 200);
    assert.doesNotMatch(res.body, /<strong>Update Progress<\/strong>/);
    assert.doesNotMatch(res.body, /<strong>Update verification pending<\/strong>/);
    assert.match(res.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}\\.`));

    // 2b. Newer available release (1.1.8) discovered AFTER successful v1.1.7 activation -> v1.1.7 remains verified complete
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        ...ctx.gitReleaseService.getState(),
        downloadStage: 'activated',
        downloadProgress: 100,
        availableVersion: '1.1.8',
        lastCheckStatus: 'update_available',
        incoming: [{ sha: 'c'.repeat(40), version: '1.1.8', source: 'd'.repeat(40), date: '2026-12-28T00:00:00Z', summary: 'v1.1.8' }],
      }, null, 2)
    );
    const rNewerAvail = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.doesNotMatch(rNewerAvail.body, /<strong>Update verification pending<\/strong>/);
    assert.match(rNewerAvail.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}\\.`));

    // 2c. Mismatched source commit -> Update verification pending (technical SHAs kept in logs, not standard banner)
    fs.writeFileSync(
      pointerFile,
      JSON.stringify(
        {
          activeVersion: releaseId,
          previousVersion: '1.1.6',
          productionCommitSha: commitSha,
          sourceCommitSha: 'e'.repeat(40),
          updatedAt: new Date().toISOString(),
          updatedBy: 'test',
        },
        null,
        2
      )
    );
    const rSrcMismatch = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.match(rSrcMismatch.body, /Update verification pending/);
    assert.doesNotMatch(rSrcMismatch.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}`));

    // Restore matching pointer sourceCommitSha for remaining checks
    fs.writeFileSync(
      pointerFile,
      JSON.stringify(
        {
          activeVersion: releaseId,
          previousVersion: '1.1.6',
          productionCommitSha: commitSha,
          sourceCommitSha: commitSha,
          updatedAt: new Date().toISOString(),
          updatedBy: 'test',
        },
        null,
        2
      )
    );

    // 3. Mismatched commit -> Update verification pending with diagnostics
    fs.writeFileSync(actFile, JSON.stringify({ status: 'completed', release: releaseId, commit: 'b'.repeat(40) }));
    const rMismatch = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.match(rMismatch.body, /Update verification pending/);
    assert.doesNotMatch(rMismatch.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}`));

    // 4. Incomplete activation (running) -> shows Update Progress, not verified complete
    fs.writeFileSync(actFile, JSON.stringify({ status: 'running', release: releaseId, commit: commitSha }));
    const rRunning = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.match(rRunning.body, /<strong>Update Progress<\/strong>/);
    assert.doesNotMatch(rRunning.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}`));

    // 5. All actual git-release-service.ts stages are mapped and previously completed activation.json never hides a newly running update
    fs.writeFileSync(actFile, JSON.stringify({ status: 'completed', release: releaseId, commit: commitSha }));

    const activeStages = [
      'fetching_remote_commit',
      'downloading_archive',
      'extracting_archive',
      'validating_metadata',
      'installing_prod_dependencies',
      'running_startup_preflight',
      'ready_for_activation',
    ];
    for (const stage of activeStages) {
      fs.writeFileSync(
        stateFile,
        JSON.stringify({ ...ctx.gitReleaseService.getState(), downloadStage: stage, downloadProgress: 40 }, null, 2)
      );
      const rStage = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
      assert.equal(rStage.statusCode, 200);
      assert.match(rStage.body, /<strong>Update Progress<\/strong>/, `Stage ${stage} should show progress tracker`);
    }

    // Failed stage must stay visible and highlight failed
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ ...ctx.gitReleaseService.getState(), downloadStage: 'failed', failedStage: 'validating_metadata', downloadError: 'Invalid checksum' }, null, 2)
    );
    const rFail = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.match(rFail.body, /<strong>Update Progress<\/strong>/);
    assert.match(rFail.body, /failed/i);

    // Rolled back stage hides active progress tracker
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ ...ctx.gitReleaseService.getState(), downloadStage: 'rolled_back', downloadProgress: 0 }, null, 2)
    );
    const rRoll = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.doesNotMatch(rRoll.body, /<strong>Update Progress<\/strong>/);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.7: getCurrentBuildInfo never falls back to root BUILD-INFO.json when running from a versioned releaseDir', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_DISABLE_IMAGE_BACKFILL = 'true';
  const root = createTempDir('bh-v117-relbi-');
  copyTemplateDirs(root);
  const releaseId = `${CMS_VERSION}-b20261227000001.cccccccc`;
  const releaseDir = path.join(root, 'shared', 'releases', releaseId);
  fs.mkdirSync(releaseDir, { recursive: true });
  copyTemplateDirs(releaseDir);

  const commitSha = 'c'.repeat(40);
  // Valid matching BUILD-INFO.json exists in root appRoot
  fs.writeFileSync(
    path.join(root, 'BUILD-INFO.json'),
    JSON.stringify({ product: 'baskethunt-cms', version: CMS_VERSION, commitSha, buildTimestampUtc: new Date().toISOString() }, null, 2)
  );

  const { app, ctx } = await createCmsApp({ appRoot: root, releaseDir, consoleLogging: false });
  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'RelBI CMS', siteUrl: 'https://relbi.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin', email: 'admin@relbi.local', password: 'StrongPassword123!', confirmPassword: 'StrongPassword123!' },
    });
    const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };

    const stateFile = path.join(ctx.paths.updateStateDir, 'git-update-state.json');
    const actFile = path.join(ctx.paths.updateStateDir, 'activation.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.mkdirSync(path.dirname(ctx.paths.pointerFile), { recursive: true });
    fs.writeFileSync(
      ctx.paths.pointerFile,
      JSON.stringify({ activeVersion: releaseId, productionCommitSha: commitSha, sourceCommitSha: commitSha, updatedAt: new Date().toISOString(), updatedBy: 'test' })
    );
    fs.writeFileSync(stateFile, JSON.stringify({ ...ctx.gitReleaseService.getState(), downloadStage: 'activated', downloadProgress: 100 }));
    fs.writeFileSync(actFile, JSON.stringify({ status: 'completed', release: releaseId, commit: commitSha }));

    // 1. Active releaseDir BUILD-INFO.json missing while valid root BUILD-INFO.json exists -> must NOT substitute root metadata
    const biMissing = ctx.gitReleaseService.getCurrentBuildInfo();
    assert.equal(biMissing.buildInfoValid, false);
    assert.equal(biMissing.buildInfoStatus, 'missing');
    assert.equal(biMissing.provenance, 'fallback_config');
    const rMissing = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.match(rMissing.body, /<strong>Update verification pending<\/strong>/);
    assert.doesNotMatch(rMissing.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}`));

    // 2. Active releaseDir BUILD-INFO.json corrupted while valid root BUILD-INFO.json exists -> must NOT substitute root metadata
    fs.writeFileSync(path.join(releaseDir, 'BUILD-INFO.json'), '{bad-json');
    const biCorrupt = ctx.gitReleaseService.getCurrentBuildInfo();
    assert.equal(biCorrupt.buildInfoValid, false);
    assert.equal(biCorrupt.buildInfoStatus, 'corrupted');
    assert.equal(biCorrupt.provenance, 'fallback_config');
    const rCorrupt = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.match(rCorrupt.body, /<strong>Update verification pending<\/strong>/);
    assert.doesNotMatch(rCorrupt.body, new RegExp(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}`));
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.7: Maintenance page renders official BasketHunt branding with 503 and Retry-After', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_DISABLE_IMAGE_BACKFILL = 'true';
  const root = createTempDir('bh-v117-maint-');
  copyTemplateDirs(root);
  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });

  try {
    ctx.maintenance.enable('Applying v1.1.7 update');
    const res = await app.inject({ method: 'GET', url: '/' });
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['retry-after'], '10');
    assert.match(String(res.headers['cache-control']), /no-store/);
    assert.match(res.body, /We're making BasketHunt better\./);
    assert.match(res.body, /Refresh Now/);
    assert.match(res.body, /#FF6B00/);
    assert.match(res.body, /aria-label="BasketHunt"/);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
