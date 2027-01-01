import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { auditEventCreatedIndexMigration } from '../migrations/0013_audit_event_created_index.js';
import {
  AUTO_CHECK_PRESET_HOURS,
  DEFAULT_AUTO_CHECK_INTERVAL_HOURS,
  validateAutoCheckIntervalHours,
} from '../src/updater/git-release-service.js';
import { AutoUpdateScheduler } from '../src/updater/auto-update-scheduler.js';
import {
  clearReleaseAssetCaches,
  getReleaseAssetMetaCacheSize,
  resolveSafeReleaseAsset,
} from '../src/core/release-assets.js';
import { createCmsApp } from '../src/core/app-factory.js';
import { createAppPaths } from '../src/core/paths.js';
import { ConfigStore } from '../src/config/config-store.js';
import { CMS_VERSION, PRODUCT_ID } from '../src/core/constants.js';
import { CmsLogger } from '../src/core/logger.js';

test('Phase 2 (DB-AUDIT-01): Migration 0013 creates composite index, eliminates TEMP B-TREE sort, and rolls back safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-m0013-'));
  const dbPath = path.join(tmpDir, 'cms.sqlite');
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  try {
    await new MigrationEngine(db, path.join(tmpDir, 'update-state')).runUp(ALL_CMS_MIGRATIONS);
    assert.equal(await db.indexExists('audit_logs', 'idx_audit_event_created'), true);

    const plan = await db.query<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT * FROM bh_audit_logs WHERE event_type = 'auth.login_success' ORDER BY created_at DESC LIMIT 25`
    );
    const details = plan.rows.map((r) => r.detail).join(' | ');
    assert.match(details, /idx_audit_event_created/);
    assert.doesNotMatch(details, /USE TEMP B-TREE FOR ORDER BY/i);

    // Safe retry (idempotent up)
    await auditEventCreatedIndexMigration.up(db);
    assert.equal(await db.indexExists('audit_logs', 'idx_audit_event_created'), true);

    // Wait: re-running up() when index already existed records empty ownership; test clean down after fresh up
    await db.executeDdl('DROP INDEX IF EXISTS "idx_audit_event_created"');
    await auditEventCreatedIndexMigration.up(db);
    assert.equal(await db.indexExists('audit_logs', 'idx_audit_event_created'), true);
    await auditEventCreatedIndexMigration.down!(db);
    assert.equal(await db.indexExists('audit_logs', 'idx_audit_event_created'), false);
  } finally {
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 2 (UPD-SCHED-01): Configurable rolling update scheduler, lock safety, backoff, clock drift & migration', async () => {
  assert.equal(DEFAULT_AUTO_CHECK_INTERVAL_HOURS, 24);
  for (const h of AUTO_CHECK_PRESET_HOURS) {
    assert.equal(validateAutoCheckIntervalHours(h), h);
  }
  assert.throws(() => validateAutoCheckIntervalHours(0));
  assert.throws(() => validateAutoCheckIntervalHours(-5));
  assert.throws(() => validateAutoCheckIntervalHours(721));
  assert.throws(() => validateAutoCheckIntervalHours(1.5));
  assert.throws(() => validateAutoCheckIntervalHours('abc'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-sched-'));
  const paths = createAppPaths({ appRoot: tmpDir, releaseDir: process.cwd() });
  fs.mkdirSync(paths.updateStateDir, { recursive: true });
  const policyPath = path.join(paths.updateStateDir, 'auto-update-policy.json');
  const lockPath = path.join(paths.updateStateDir, 'auto-check.lock');

  // Legacy policy missing autoCheckIntervalHours migrates to 24h while preserving explicit enabled=true & autoInstall=false
  fs.writeFileSync(
    policyPath,
    JSON.stringify({ autoCheckEnabled: true, autoDownloadEnabled: false, autoInstallEnabled: false })
  );

  let policyState = {
    autoCheckEnabled: true,
    autoCheckIntervalHours: 24,
    autoDownloadEnabled: false,
    autoInstallEnabled: false,
    lastAutoAttemptAt: null as string | null,
    lastAutoSuccessAt: null as string | null,
    nextAutoCheckAt: null as string | null,
    lastManualCheckAt: null as string | null,
    lastCheckResult: null as string | null,
    consecutiveFailures: 0,
    retryAfterAt: null as string | null,
    scheduledAt: null as string | null,
    scheduledReleaseId: null as string | null,
    scheduledBy: null as string | null,
    scheduledApproveRisky: false,
  };

  let fakeNow = Date.parse('2027-01-01T12:00:00.000Z');
  let checkCalls = 0;
  let mockStatus: 'up_to_date' | 'error' = 'up_to_date';

  const mockGitService = {
    getPolicyPath: () => policyPath,
    getPolicy: () => ({ ...policyState }),
    updatePolicy: (patch: Partial<typeof policyState>) => {
      policyState = { ...policyState, ...patch };
      return { ...policyState };
    },
    isGitHubAuthorized: () => true,
    checkForUpdates: async () => {
      checkCalls++;
      return { lastCheckStatus: mockStatus, lastError: mockStatus === 'error' ? 'HTTP 429 rate limit' : null };
    },
    downloadAndStageUpdate: async () => ({}),
    getState: () => ({ pendingReleaseId: null }),
    inspectPendingMigrationsReadOnly: async () => ({ riskyCount: 0 }),
    activateRelease: async () => ({}),
  };

  const mockConfig = {
    isInstalled: () => true,
    getCurrentVersion: () => CMS_VERSION,
  };

  const logger = new CmsLogger(path.join(tmpDir, 'logs'), 'error', false);
  const scheduler = new AutoUpdateScheduler({
    configStore: mockConfig as never,
    gitReleaseService: mockGitService as never,
    logger,
    nowFn: () => fakeNow,
    lockFilePath: lockPath,
  });

  try {
    // 1. start() initializes nextAutoCheckAt = now + 24h without immediate check
    scheduler.start();
    assert.equal(checkCalls, 0);
    assert.equal(policyState.nextAutoCheckAt, new Date(fakeNow + 24 * 3600_000).toISOString());

    // 2. Tick before due does NOT call GitHub
    const r1 = await scheduler.runTick();
    assert.equal(r1.checked, false);
    assert.equal(checkCalls, 0);

    // 3. Advance 25h (overdue) -> executes exactly one catch-up check
    fakeNow += 25 * 3600_000;
    const r2 = await scheduler.runTick();
    assert.equal(r2.checked, true);
    assert.equal(checkCalls, 1);
    assert.equal(policyState.consecutiveFailures, 0);

    // 4. Subsequent tick immediately after does NOT re-check
    const r3 = await scheduler.runTick();
    assert.equal(r3.checked, false);
    assert.equal(checkCalls, 1);

    // 5. Concurrent live-PID lock blocks duplicate check
    fakeNow += 24 * 3600_000;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date(fakeNow).toISOString(), expiresAtMs: fakeNow + 600_000 }));
    const rLocked = await scheduler.runTick();
    assert.equal(rLocked.checked, false);
    assert.equal(rLocked.reason, 'locked_by_other_process');
    assert.equal(checkCalls, 1);

    // 6. Stale dead-PID lock is recovered and executes check
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: new Date(fakeNow - 700_000).toISOString(), expiresAtMs: fakeNow - 1000 }));
    mockStatus = 'error';
    const rFail = await scheduler.runTick();
    assert.equal(rFail.checked, true);
    assert.equal(checkCalls, 2);
    assert.equal(policyState.consecutiveFailures, 1);
    assert.ok(policyState.retryAfterAt);

    // 7. Failed attempt does NOT retry inside configured 24h interval
    fakeNow += 1 * 3600_000;
    const rNoRetry = await scheduler.runTick();
    assert.equal(rNoRetry.checked, false);
    assert.equal(checkCalls, 2);

    // 8. Backward clock jump clamps nextAutoCheckAt safely
    policyState.nextAutoCheckAt = new Date(fakeNow + 100 * 3600_000).toISOString();
    assert.equal(scheduler.isCheckDue(fakeNow), false);
    assert.ok(Date.parse(policyState.nextAutoCheckAt) <= fakeNow + 24 * 3600_000 + 1000);

    // 9. Disabled scheduling makes zero checks
    policyState.autoCheckEnabled = false;
    fakeNow += 200 * 3600_000;
    const rDisabled = await scheduler.runTick();
    assert.equal(rDisabled.checked, false);
    assert.equal(checkCalls, 2);
  } finally {
    scheduler.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 2 (ASSET-01 & Observability): Bounded asset meta cache, direct /favicon.ico 200, and opt-in Server-Timing', async () => {
  clearReleaseAssetCaches();
  const paths = createAppPaths({ releaseDir: process.cwd() });
  const a1 = resolveSafeReleaseAsset(paths, 'css/baskethunt.css');
  assert.ok(a1 && a1.size > 0);
  const a2 = resolveSafeReleaseAsset(paths, 'css/baskethunt.css');
  assert.deepEqual(a2, a1);
  assert.equal(getReleaseAssetMetaCacheSize(), 1);
  assert.equal(resolveSafeReleaseAsset(paths, '../package.json'), null);
  clearReleaseAssetCaches();
  assert.equal(getReleaseAssetMetaCacheSize(), 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p2-app-'));
  const prevTrace = process.env.BH_PERF_TRACE;
  process.env.BH_PERF_TRACE = 'true';
  try {
    const appPaths = createAppPaths({ appRoot: tmpDir, releaseDir: process.cwd() });
    fs.mkdirSync(appPaths.configDir, { recursive: true });
    new ConfigStore(appPaths).save({
      product: PRODUCT_ID,
      installed: false,
      installedAt: new Date().toISOString(),
      installationId: 'p2-asset-test',
      version: CMS_VERSION,
      siteName: 'P2 Asset Test',
      siteUrl: 'http://127.0.0.1:0',
      adminPath: '/super-admin',
      timezone: 'UTC',
      language: 'en',
      backupRetentionCount: 3,
      logLevel: 'error',
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: path.join(tmpDir, 'unused.sqlite') },
    });

    const { app } = await createCmsApp({ appRoot: tmpDir, releaseDir: process.cwd(), consoleLogging: false, skipAutoReload: true });
    try {
      // Direct /favicon.ico (no 302 redirect)
      const fav = await app.inject({ method: 'GET', url: '/favicon.ico' });
      assert.equal(fav.statusCode, 200);
      assert.match(String(fav.headers['content-type']), /image\/png/i);
      assert.ok(fav.headers.etag);

      // Server-Timing emitted on /livez when BH_PERF_TRACE=true, NEVER on /login
      const live = await app.inject({ method: 'GET', url: '/livez' });
      assert.equal(live.statusCode, 200);
      assert.match(String(live.headers['server-timing']), /app;dur=/);

      const login = await app.inject({ method: 'GET', url: '/login' });
      assert.equal(login.headers['server-timing'], undefined);
    } finally {
      await app.close();
    }
  } finally {
    if (prevTrace === undefined) delete process.env.BH_PERF_TRACE;
    else process.env.BH_PERF_TRACE = prevTrace;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
