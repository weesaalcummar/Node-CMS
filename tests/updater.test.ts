import semver from 'semver';
import { CMS_VERSION } from '../src/core/constants.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { createCmsApp } from '../src/core/app-factory.js';
import { generateEd25519KeyPair, loadTrustedPublicKeys } from '../src/updater/crypto.js';
import { buildSignedUpdatePackage } from '../tools/update-builder.js';

async function createRawZip(targetPath: string, entries: Array<{ name: string; content: string | Buffer }>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(targetPath);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', () => resolve());
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const e of entries) {
      archive.append(e.content, { name: e.name });
    }
    void archive.finalize();
  });
}

async function setupInstalledCms(tmpDir: string, trustedPubPem: string, keyId: string) {
  const { app, ctx } = await createCmsApp({
    appRoot: process.cwd(),
    sharedRoot: path.join(tmpDir, 'shared'),
    releasesRoot: path.join(tmpDir, 'releases'),
    pointerFile: path.join(tmpDir, 'current-release.json'),
    consoleLogging: false,
    skipAutoReload: true,
    extraTrustedKeys: [{ pem: trustedPubPem, source: 'production-file', keyId }],
  });

  await ctx.installerService.executeInstall({
    db: { driver: 'sqlite', prefix: 'bh_' },
    site: {
      siteName: 'Upgrade Test CMS',
      siteUrl: 'http://localhost:3000',
      timezone: 'UTC',
      language: 'en',
    },
    admin: {
      fullName: 'Upgrade Admin',
      email: 'ops@baskethunt.test',
      password: 'StrongPassword123',
      confirmPassword: 'StrongPassword123',
    },
  });

  return { app, ctx };
}

const nextVersion = semver.inc(CMS_VERSION, 'patch')!;
const zipName = `baskethunt-cms-${nextVersion}.zip`;

test('Update Center full lifecycle: upgrade, rollback and reinstall', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-upd-'));
  const keys = generateEd25519KeyPair();
  const { app, ctx } = await setupInstalledCms(tmpDir, keys.publicKeyPem, keys.keyId);

  try {
    // Build real signed patch package using test key
    const src101 = path.join(tmpDir, 'src101');
    const relDir = path.join(src101, 'release');
    const migDir = path.join(src101, 'migrations');
    fs.mkdirSync(relDir, { recursive: true });
    fs.mkdirSync(migDir, { recursive: true });
    fs.writeFileSync(path.join(relDir, 'release.json'), JSON.stringify({ product: 'baskethunt-cms', version: nextVersion }));
    fs.writeFileSync(
      path.join(migDir, '0002_test_meta.migration.json'),
      JSON.stringify({
        id: '0002_test_meta',
        description: 'Add test metadata table',
        reversible: true,
        sqliteUp: [
          'CREATE TABLE IF NOT EXISTS "{{prefix}}release_metadata" (meta_key TEXT PRIMARY KEY, meta_value TEXT NOT NULL)',
          `INSERT INTO \"{{prefix}}release_metadata\" (meta_key, meta_value) VALUES ('channel', '${nextVersion}-stable')`,
        ],
        sqliteDown: ['DROP TABLE IF EXISTS "{{prefix}}release_metadata"'],
      })
    );

    const zip101 = path.join(tmpDir, zipName);
    await buildSignedUpdatePackage({
      version: nextVersion,
      minimumVersion: CMS_VERSION,
      maximumVersion: CMS_VERSION,
      description: 'Test patch upgrade',
      releaseDir: relDir,
      migrationsDir: migDir,
      outputZip: zip101,
      privateKeyPem: keys.privateKeyPem,
    });

    // Seed custom setting to verify data preservation across update & rollback
    const db = ctx.dbManager.get();
    await db.query(
      `INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`,
      ['preserve_marker', 'keep-this-value', 'general', new Date().toISOString()]
    );

    // 1. Stage & verify package 1.0.1
    const staged = await ctx.updateEngine.inspectAndStagePackage(zip101, zipName);
    assert.equal(staged.compatibility.compatible, true);
    assert.equal(staged.signature.valid, true);
    assert.equal(staged.checksumVerified, true);

    // 2. Apply update original version -> next version
    const jobId = await ctx.updateEngine.startUpdateJob(staged.stagedId, 'ops@baskethunt.test', { wait: true });
    const job = await ctx.updateEngine.getJob(jobId);
    assert.equal(job?.status, 'completed');
    assert.equal(ctx.configStore.getCurrentVersion(), nextVersion);
    assert.equal(ctx.releaseManager.getActiveVersion(), nextVersion);
    assert.ok(job?.backup_id);

    // Verify migration created table & data survived
    const metaRows = await db.query<{ meta_value: string }>(
      `SELECT meta_value FROM ${db.table('release_metadata')} WHERE meta_key = 'channel'`
    );
    assert.equal(metaRows.rows[0]?.meta_value, `${nextVersion}-stable`);

    const preserved = await db.query<{ setting_value: string }>(
      `SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = 'preserve_marker'`
    );
    assert.equal(preserved.rows[0]?.setting_value, 'keep-this-value');

    const adminStillExists = await db.query<{ email: string }>(
      `SELECT email FROM ${db.table('administrators')} WHERE email = 'ops@baskethunt.test'`
    );
    assert.equal(adminStillExists.rows.length, 1);

    // 3. Roll back to original version using pre-update backup
    const rbk = await ctx.updateEngine.rollbackToBackup(job!.backup_id!, 'ops@baskethunt.test');
    assert.equal(rbk.restoredVersion, CMS_VERSION);
    assert.equal(ctx.configStore.getCurrentVersion(), CMS_VERSION);
    assert.equal(ctx.releaseManager.getActiveVersion(), CMS_VERSION);
    const tablesAfterRollback = await db.listTables();
    assert.ok(!tablesAfterRollback.includes(db.table('release_metadata')));

    // Custom setting preserved after rollback too
    const preservedAfterRbk = await db.query<{ setting_value: string }>(
      `SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = 'preserve_marker'`
    );
    assert.equal(preservedAfterRbk.rows[0]?.setting_value, 'keep-this-value');

    // 4. Reinstall next version cleanly
    const stagedAgain = await ctx.updateEngine.inspectAndStagePackage(zip101, zipName);
    const job2 = await ctx.updateEngine.startUpdateJob(stagedAgain.stagedId, 'ops@baskethunt.test', { wait: true });
    assert.equal((await ctx.updateEngine.getJob(job2))?.status, 'completed');
    assert.equal(ctx.configStore.getCurrentVersion(), nextVersion);

    // 5. Duplicate next version update is blocked once on next version
    const dupStage = await ctx.updateEngine.inspectAndStagePackage(zip101, zipName);
    assert.equal(dupStage.compatibility.compatible, false);
    assert.ok(dupStage.compatibility.reasons.some((r) => /duplicate/i.test(r)));
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Update Center negative security & failure-recovery tests', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-neg-'));
  const trustedKeys = generateEd25519KeyPair();
  const rogueKeys = generateEd25519KeyPair();
  const { app, ctx } = await setupInstalledCms(tmpDir, trustedKeys.publicKeyPem, trustedKeys.keyId);

  try {
    // 1. Corrupt / invalid ZIP
    const badZip = path.join(tmpDir, 'corrupt.zip');
    fs.writeFileSync(badZip, 'this is not a zip file at all');
    await assert.rejects(() => ctx.updateEngine.inspectAndStagePackage(badZip, 'corrupt.zip'), /Invalid or corrupt ZIP/i);

    // 2. Malicious path traversal archive entry
    const travZip = path.join(tmpDir, 'traversal.zip');
    await createRawZip(travZip, [{ name: '../evil.sh', content: 'echo pwn' }]);
    await assert.rejects(() => ctx.updateEngine.inspectAndStagePackage(travZip, 'traversal.zip'), /traversal|allowlist/i);

    // 3. Protected .env replacement attempt
    const envZip = path.join(tmpDir, 'env.zip');
    await createRawZip(envZip, [{ name: 'release/.env', content: 'SECRET=evil' }]);
    await assert.rejects(() => ctx.updateEngine.inspectAndStagePackage(envZip, 'env.zip'), /protected path/i);

    // 4. Unsigned / rogue-signed package rejected
    const relDir = path.join(tmpDir, 'rel_ok');
    fs.mkdirSync(relDir, { recursive: true });
    fs.writeFileSync(path.join(relDir, 'release.json'), JSON.stringify({ version: nextVersion }));
    const rogueZip = path.join(tmpDir, 'rogue.zip');
    await buildSignedUpdatePackage({
      version: nextVersion,
      minimumVersion: CMS_VERSION,
      maximumVersion: CMS_VERSION,
      description: 'Rogue update',
      releaseDir: relDir,
      outputZip: rogueZip,
      privateKeyPem: rogueKeys.privateKeyPem,
    });
    await assert.rejects(() => ctx.updateEngine.inspectAndStagePackage(rogueZip, 'rogue.zip'), /Signature verification failed/i);

    // 5. Wrong product identifier rejected by compatibility check
    const wrongProdZip = path.join(tmpDir, 'wrongprod.zip');
    await buildSignedUpdatePackage({
      product: 'different-cms',
      version: nextVersion,
      minimumVersion: CMS_VERSION,
      maximumVersion: CMS_VERSION,
      description: 'Wrong product',
      releaseDir: relDir,
      outputZip: wrongProdZip,
      privateKeyPem: trustedKeys.privateKeyPem,
    });
    const wrongProdStaged = await ctx.updateEngine.inspectAndStagePackage(wrongProdZip, 'wrongprod.zip');
    assert.equal(wrongProdStaged.compatibility.compatible, false);
    assert.ok(wrongProdStaged.compatibility.reasons.some((r) => /Product mismatch/i.test(r)));

    // 6. Simulated backup failure blocks update and leaves CMS at original version
    const goodZip = path.join(tmpDir, 'good.zip');
    await buildSignedUpdatePackage({
      version: nextVersion,
      minimumVersion: CMS_VERSION,
      maximumVersion: CMS_VERSION,
      description: 'Valid update',
      releaseDir: relDir,
      outputZip: goodZip,
      privateKeyPem: trustedKeys.privateKeyPem,
    });
    const goodStaged = await ctx.updateEngine.inspectAndStagePackage(goodZip, 'good.zip');
    const failedBkpJob = await ctx.updateEngine.startUpdateJob(goodStaged.stagedId, 'ops@baskethunt.test', {
      simulateBackupFailure: true,
      wait: true,
    });
    assert.equal((await ctx.updateEngine.getJob(failedBkpJob))?.status, 'failed');
    assert.equal(ctx.configStore.getCurrentVersion(), CMS_VERSION);
    assert.equal(ctx.maintenance.isActive(), false);

    // 7. Invalid migration triggers automatic rollback to original version
    const badMigDir = path.join(tmpDir, 'badmig');
    fs.mkdirSync(badMigDir, { recursive: true });
    fs.writeFileSync(
      path.join(badMigDir, '0002_broken.migration.json'),
      JSON.stringify({
        id: '0002_broken',
        description: 'Broken SQL migration',
        sqliteUp: ['THIS IS NOT VALID SQL AT ALL'],
      })
    );
    const badMigZip = path.join(tmpDir, 'badmig.zip');
    await buildSignedUpdatePackage({
      version: nextVersion,
      minimumVersion: CMS_VERSION,
      maximumVersion: CMS_VERSION,
      description: 'Broken migration update',
      releaseDir: relDir,
      migrationsDir: badMigDir,
      outputZip: badMigZip,
      privateKeyPem: trustedKeys.privateKeyPem,
    });
    const badMigStaged = await ctx.updateEngine.inspectAndStagePackage(badMigZip, 'badmig.zip');
    const badMigJob = await ctx.updateEngine.startUpdateJob(badMigStaged.stagedId, 'ops@baskethunt.test', { wait: true });
    assert.equal((await ctx.updateEngine.getJob(badMigJob))?.status, 'failed');
    assert.equal(ctx.configStore.getCurrentVersion(), CMS_VERSION);
    assert.equal(ctx.maintenance.isActive(), false);

    // 8. Simulated health-check failure triggers automatic rollback
    const healthFailJob = await ctx.updateEngine.startUpdateJob(goodStaged.stagedId, 'ops@baskethunt.test', {
      simulateHealthFailure: true,
      wait: true,
    });
    assert.equal((await ctx.updateEngine.getJob(healthFailJob))?.status, 'failed');
    assert.equal(ctx.configStore.getCurrentVersion(), CMS_VERSION);
    assert.equal(ctx.maintenance.isActive(), false);

    // 9. Unauthorized update upload rejected (redirects to /login)
    const unauthUpload = await app.inject({ method: 'POST', url: '/super-admin/updates/upload' });
    assert.equal(unauthUpload.statusCode, 302);
    assert.equal(unauthUpload.headers.location, '/login');

    // 10. Production mode strictly rejects dev keys when NODE_ENV=production
    const prevEnv = process.env.NODE_ENV;
    const prevTrust = process.env.BH_TRUST_DEV_KEYS;
    process.env.NODE_ENV = 'production';
    delete process.env.BH_TRUST_DEV_KEYS;
    try {
      const prodKeys = loadTrustedPublicKeys(process.cwd());
      assert.equal(prodKeys.some((k) => k.source === 'development'), false);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevTrust !== undefined) process.env.BH_TRUST_DEV_KEYS = prevTrust;
    }
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 02: Schema DDL export and backup restoration preserve and verify explicit indexes and views', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-schema-idx-'));
  const keys = generateEd25519KeyPair();
  const { app, ctx } = await setupInstalledCms(tmpDir, keys.publicKeyPem, keys.keyId);

  try {
    const db = ctx.dbManager.get();
    const expectedIndexes = [
      'idx_sessions_admin',
      'idx_update_logs_job',
      'idx_login_attempts_lookup',
      'idx_audit_tenant',
      'idx_vpn_tenant_status',
    ];

    const initialIndexes = (await db.listIndexes()).map((i) => i.name);
    for (const idx of expectedIndexes) {
      assert.ok(initialIndexes.some((name) => name === idx || name.endsWith(idx)), `Expected initial schema index ${idx}`);
    }

    // Create an explicit SQL view to verify views are also preserved & verified
    await db.query(
      `CREATE VIEW "${db.table('active_admins_view')}" AS SELECT id, email, role FROM "${db.table('administrators')}" WHERE status = 'active'`
    );
    assert.ok((await db.listViews()).some((v) => v.name === db.table('active_admins_view')));

    // Verify isolated schema reconstruction via exportSchemaDdl preserves indexes
    const tables = await db.listTables();
    const sessionsDdl = await db.exportSchemaDdl(db.table('sessions'));
    assert.match(sessionsDdl, /CREATE INDEX[\s\S]*idx_sessions_admin/i);
    assert.ok(tables.includes(db.table('audit_logs')));

    // Full backup archive create & restore verifies all explicit indexes and views
    const backup = await ctx.backupService.createBackup({
      version: '1.0.0',
      triggerType: 'manual',
      createdBy: 'ops@baskethunt.test',
    });
    const restored = await ctx.backupService.restoreBackup(backup.backup_id);
    for (const idx of expectedIndexes) {
      assert.ok(restored.restoredIndexes.some((name) => name === idx || name.endsWith(idx)), `Expected restored backup index ${idx}`);
    }
    assert.ok(restored.restoredViews.includes(db.table('active_admins_view')));

    const afterRestoreIndexes = (await db.listIndexes()).map((i) => i.name);
    for (const idx of expectedIndexes) {
      assert.ok(afterRestoreIndexes.some((name) => name === idx || name.endsWith(idx)), `Expected post-restore DB index ${idx}`);
    }
    assert.ok((await db.listViews()).some((v) => v.name === db.table('active_admins_view')));
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

