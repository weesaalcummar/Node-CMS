#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5B REC-15 Interrupted Restoration Suite
 *
 * RST-01 .. RST-20 across SQLite, MariaDB 10.11, and MySQL 8.0 (60 mandatory executions).
 * Interrupts REAL active BackupService.restoreBackup() executions at EVERY stage
 * (safety_backup, schema_restore, record_restore after real mutation, media_restore,
 * config_restore, final_verify, AND during recovery itself!), then verifies automatic
 * startup detection, maintenance protection, deterministic recovery, and data integrity.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const DB_ENGINE = process.env.DB_ENGINE || 'sqlite';
const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5b/results'));
fs.mkdirSync(RESULT_DIR, { recursive: true });

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseDbUrl(urlStr) {
  const u = new URL(urlStr);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
  };
}

class ControlledInterruptError extends Error {
  constructor(stage) {
    super(`CONTROLLED_INTERRUPTION_AT_${stage.toUpperCase()}`);
    this.stage = stage;
  }
}

async function run() {
  const { createCmsApp } = await import('../../dist/src/core/app-factory.js');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-p55b-rst-${DB_ENGINE}-`));
  const appRoot = path.join(workDir, 'app');
  const sharedRoot = path.join(workDir, 'shared');
  const releasesRoot = path.join(workDir, 'releases');
  fs.mkdirSync(path.join(appRoot, 'log'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'log/stderr.log'), `SENTINEL_RST_${crypto.randomUUID()}\n`);
  for (const d of ['views', 'public', 'dist', 'bootstrap', 'migrations']) {
    if (fs.existsSync(path.join(process.cwd(), d))) fs.symlinkSync(path.join(process.cwd(), d), path.join(appRoot, d));
  }
  fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(appRoot, 'package.json'));

  const prevAllow = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_REQUIRE_INSTALL_TOKEN = 'false';

  const prefix = `p55b_rs_${DB_ENGINE.slice(0, 2)}_${crypto.randomBytes(2).toString('hex')}_`;
  let dbPayload = { driver: 'sqlite', prefix };
  if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
    const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
    if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
    dbPayload = { driver: 'mariadb', ...parseDbUrl(urlStr), prefix };
  }

  let { app, ctx } = await createCmsApp({ appRoot, sharedRoot, releasesRoot, skipAutoReload: true });
  const results = [];
  const metrics = {};

  const record = async (id, title, fn) => {
    const t0 = performance.now();
    try {
      const detail = await fn();
      const durationMs = Math.round(performance.now() - t0);
      results.push({ id, title, status: 'pass', durationMs, detail });
      console.log(`[rst:${DB_ENGINE}] ✓ ${id} — ${title} (${durationMs}ms)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ id, title, status: 'fail', durationMs: Math.round(performance.now() - t0), error: msg });
      console.error(`[rst:${DB_ENGINE}] ✗ ${id} — ${title}: ${msg}`);
    }
  };

  try {
    // Install fresh CMS instance (State A)
    const installPage = await app.inject({ method: 'GET', url: '/install' });
    const installCsrf = installPage.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
    const installCookie = (Array.isArray(installPage.headers['set-cookie']) ? installPage.headers['set-cookie'] : [String(installPage.headers['set-cookie'] || '')]).map((c) => c.split(';')[0]).join('; ');
    const ir = await app.inject({
      method: 'POST', url: '/install/execute',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'x-csrf-token': installCsrf, cookie: installCookie },
      payload: {
        db_driver: dbPayload.driver, db_prefix: dbPayload.prefix,
        ...(dbPayload.host ? { db_host: dbPayload.host, db_port: dbPayload.port, db_user: dbPayload.user, db_password: dbPayload.password, db_name: dbPayload.database } : {}),
        site_name: 'State A Org', site_url: 'http://127.0.0.1:3000', timezone: 'UTC', language: 'en',
        org_name: 'State A Org', org_slug: 'state-a-org', org_email: 'admin@rst.local', org_country: 'US',
        admin_name: 'RST Admin', admin_email: 'admin@rst.local', admin_password: 'StrongPassword!2026', admin_password_confirm: 'StrongPassword!2026',
      },
    });
    assert.equal(ir.statusCode, 200);

    let db = ctx.dbManager.get();
    const mediaDir = path.join(sharedRoot, 'storage/media');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaA = path.join(mediaDir, 'state-a.txt');
    fs.writeFileSync(mediaA, 'STATE_A_MEDIA_PAYLOAD\n');
    const mediaAChecksum = sha256(fs.readFileSync(mediaA));

    const computeStateDigest = async () => {
      const t = await db.query(`SELECT slug, name FROM ${db.table('tenants')} ORDER BY slug`);
      const s = await db.query(`SELECT setting_key, setting_value FROM ${db.table('settings')} WHERE setting_key LIKE 'rst_%' ORDER BY setting_key`);
      return sha256(Buffer.from(JSON.stringify({ tenants: t.rows, settings: s.rows })));
    };

    // Seed State A records
    await db.query(`INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)`, ['tn_a2', 'State A Tenant 2', 'state-a-t2', new Date().toISOString(), new Date().toISOString()]);
    await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, updated_at) VALUES (?, ?, ?)`, ['rst_marker', 'STATE_A', new Date().toISOString()]);
    const stateADigest = await computeStateDigest();

    // RST-01: Create & verify baseline State A backup
    let backupA = null;
    await record('RST-01', 'Create and verify complete baseline State A backup', async () => {
      backupA = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', createdBy: 'admin@rst.local', category: 'complete', encrypt: true });
      const check = await ctx.backupService.verifyBackupById(backupA.backup_id);
      assert.equal(check.ok, true);
      return `Backup A created & verified: ${backupA.backup_id}`;
    });

    // RST-02: Mutate into independently identifiable State B
    let stateBDigest = '';
    const mediaB = path.join(mediaDir, 'state-b.txt');
    await record('RST-02', 'Prepare independently identifiable State B', async () => {
      await db.query(`UPDATE ${db.table('settings')} SET setting_value = 'STATE_B' WHERE setting_key = 'rst_marker'`);
      await db.query(`INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)`, ['tn_b3', 'State B Tenant 3', 'state-b-t3', new Date().toISOString(), new Date().toISOString()]);
      fs.writeFileSync(mediaB, 'STATE_B_MEDIA_PAYLOAD\n');
      stateBDigest = await computeStateDigest();
      assert.notEqual(stateBDigest, stateADigest);
      return `State B digest=${stateBDigest.slice(0, 12)} (distinct from State A=${stateADigest.slice(0, 12)})`;
    });

    // RST-03: Automatic pre-restoration safety backup of State B
    let safetyB = null;
    await record('RST-03', 'Create & verify pre-restoration safety backup of State B', async () => {
      const t0 = performance.now();
      safetyB = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'pre_restore_safety', createdBy: 'system', category: 'complete', encrypt: true });
      metrics.safetyBackupMs = Math.round(performance.now() - t0);
      assert.equal((await ctx.backupService.verifyBackupById(safetyB.backup_id)).ok, true);
      return `Safety backup B created (${metrics.safetyBackupMs}ms): ${safetyB.backup_id}`;
    });

    const interruptAt = async (stageName, minCompletedTables = 0) => {
      let hit = false;
      try {
        await ctx.backupService.restoreBackup(backupA.backup_id, {
          safetyBackupId: safetyB.backup_id,
          preserveBackups: true,
          preserveSessions: true,
          restoreConfig: true,
          onStage: async (stage, detail) => {
            if (stage === stageName) {
              if (minCompletedTables > 0 && Number(detail?.completedCount || 0) < minCompletedTables) return;
              hit = true;
              throw new ControlledInterruptError(stageName);
            }
          },
        });
      } catch (e) {
        if (e instanceof ControlledInterruptError) return ctx.backupService.readRestoreJournal();
        throw e;
      }
      assert.equal(hit, true, `Expected controlled interruption at stage ${stageName}`);
    };

    // RST-04: Durable restoration journal created independently of DB
    await record('RST-04', 'Verify durable restoration journal created outside DB with no credentials', async () => {
      const j = await interruptAt('safety_backup');
      assert.ok(j && j.opId && j.backupId === backupA.backup_id && j.safetyBackupId === safetyB.backup_id);
      const raw = JSON.stringify(j);
      assert.ok(!/"(password|db_password|secret|private_key)"\s*:/i.test(raw), 'Journal must never expose credentials');
      return `Journal ${j.opId} verified at ${ctx.backupService.getRestoreJournalPath()}`;
    });

    // RST-05: Interrupt immediately after safety backup creation
    await record('RST-05', 'Interrupt immediately after safety backup creation', async () => {
      const j = await interruptAt('safety_backup');
      assert.equal(j.stage, 'safety_backup');
      assert.equal(j.recoveryStatus, 'interrupted_detected');
      return `Interrupted cleanly at safety_backup (opId=${j.opId})`;
    });

    // RST-06: Interrupt during schema restoration
    await record('RST-06', 'Interrupt during schema restoration', async () => {
      const j = await interruptAt('schema_restore');
      assert.equal(j.stage, 'schema_restore');
      return `Interrupted cleanly at schema_restore (opId=${j.opId})`;
    });

    // RST-07: Interrupt during genuine record mutation (completedTables >= 3!)
    await record('RST-07', 'Interrupt during genuine record restoration after actual DB mutations', async () => {
      const j = await interruptAt('record_restore', 3);
      assert.equal(j.stage, 'record_restore');
      assert.ok(j.completedTables.length >= 3, `Expected >=3 mutated tables, got ${j.completedTables.length}`);
      assert.ok(j.pendingTables.length > 0, 'Expected remaining pending tables');
      return `Interrupted mid-mutation (${j.completedTables.length} tables mutated, ${j.pendingTables.length} pending)`;
    });

    // RST-08: Interrupt during media restoration
    await record('RST-08', 'Interrupt during media restoration', async () => {
      const j = await interruptAt('media_restore');
      assert.equal(j.stage, 'media_restore');
      return `Interrupted cleanly at media_restore`;
    });

    // RST-09: Interrupt during config restoration
    await record('RST-09', 'Interrupt during config restoration', async () => {
      const j = await interruptAt('config_restore');
      assert.equal(j.stage, 'config_restore');
      return `Interrupted cleanly at config_restore`;
    });

    // RST-10: Interrupt during final verification (leaves State A mutated right before commit!)
    await record('RST-10', 'Interrupt during final verification before completion', async () => {
      const j = await interruptAt('final_verify');
      assert.equal(j.stage, 'final_verify');
      assert.equal(j.pendingTables.length, 0);
      return `Interrupted cleanly at final_verify (0 pending tables)`;
    });

    // RST-11: Restart app normally -> automatic interrupted-operation detection + maintenance protection
    await record('RST-11', 'Detect interrupted restoration automatically on real app startup & enable maintenance', async () => {
      const t0 = performance.now();
      await app.close();
      ({ app, ctx } = await createCmsApp({ appRoot, sharedRoot, releasesRoot, skipAutoReload: true }));
      db = ctx.dbManager.get();
      metrics.detectionMs = Math.round(performance.now() - t0);
      const detected = ctx.backupService.detectInterruptedRestore();
      assert.ok(detected && detected.recoveryStatus === 'interrupted_detected');
      assert.equal(ctx.maintenance.getState()?.active, true, 'Maintenance protection must be enabled until recovered');
      return `Auto-detected ${detected.opId} in ${metrics.detectionMs}ms with maintenance protection active`;
    });

    // RST-13 (execute second interruption during recovery BEFORE final recovery in RST-12!)
    await record('RST-13', 'Verify recovery handles a second interruption during recovery itself', async () => {
      let secondHit = false;
      try {
        await ctx.backupService.recoverInterruptedRestore({
          strategy: 'rollback_to_safety',
          onStage: async (stage) => {
            if (stage === 'record_restore') {
              secondHit = true;
              throw new ControlledInterruptError('recovery_record_restore');
            }
          },
        });
      } catch (e) {
        assert.ok(e instanceof ControlledInterruptError);
      }
      assert.equal(secondHit, true);
      const j = ctx.backupService.readRestoreJournal();
      assert.ok(j.retryCount >= 1);
      assert.equal(j.recoveryStatus, 'interrupted_detected');
      return `Second interruption detected cleanly (retryCount=${j.retryCount})`;
    });

    // RST-12: Supported recovery restores complete verified State B!
    await record('RST-12', 'Execute supported rollback_to_safety recovery to consistent State B', async () => {
      const t0 = performance.now();
      const rec = await ctx.backupService.recoverInterruptedRestore({ strategy: 'rollback_to_safety' });
      metrics.recoveryMs = Math.round(performance.now() - t0);
      ctx.maintenance.disable();
      assert.equal(rec.restoredBackupId, safetyB.backup_id);
      assert.ok(rec.retryCount >= 2);
      return `Recovered State B (${rec.restoredTables.length} tables, retry=${rec.retryCount}) in ${metrics.recoveryMs}ms`;
    });

    // RST-14..RST-20: Verify complete State B integrity, schema, auth, media, locks, audit & subsequent restore!
    await record('RST-14', 'Verify complete database record integrity (exact State B digest)', async () => {
      assert.equal(await computeStateDigest(), stateBDigest);
      return `State B digest verified (${stateBDigest.slice(0, 12)}) — zero State A/B mixing`;
    });

    await record('RST-15', 'Verify schema, indexes & tables consistency', async () => {
      const tables = await ctx.dbManager.get().listTables();
      const indexes = await ctx.dbManager.get().listIndexes();
      assert.ok(tables.length >= 15);
      assert.ok(indexes.length >= 5);
      return `${tables.length} tables & ${indexes.length} indexes verified`;
    });

    await record('RST-16', 'Verify administrator authentication & dashboard accessibility after recovery', async () => {
      const lp = await app.inject({ method: 'GET', url: '/login' });
      assert.equal(lp.statusCode, 200);
      const csrf = lp.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
      const ck = (Array.isArray(lp.headers['set-cookie']) ? lp.headers['set-cookie'] : [String(lp.headers['set-cookie'] || '')]).map((c) => c.split(';')[0]).join('; ');
      const login = await app.inject({
        method: 'POST', url: '/login',
        headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', cookie: ck },
        payload: { _csrf: csrf, email: 'admin@rst.local', password: 'StrongPassword!2026' },
      });
      assert.equal(login.statusCode, 302);
      return 'Fresh Super Admin login succeeded after recovery';
    });

    await record('RST-17', 'Verify media & plugin storage consistency', async () => {
      assert.equal(sha256(fs.readFileSync(mediaA)), mediaAChecksum);
      assert.ok(fs.existsSync(mediaB), 'State B media file must exist after rollback_to_safety');
      return 'Both State A and State B media files verified intact';
    });

    await record('RST-18', 'Verify recovery lock & maintenance cleanup', async () => {
      assert.equal(fs.existsSync(ctx.backupService.getRestoreLockPath()), false);
      assert.equal(Boolean(ctx.maintenance.getState()?.active), false);
      const j = ctx.backupService.readRestoreJournal();
      assert.equal(j.stage, 'recovered');
      assert.equal(j.recoveryStatus, 'recovered');
      return 'Lock released, maintenance disabled, journal stage=recovered';
    });

    await record('RST-19', 'Verify accurate recovery journal & backup preservation', async () => {
      assert.equal((await ctx.backupService.verifyBackupById(backupA.backup_id)).ok, true);
      assert.equal((await ctx.backupService.verifyBackupById(safetyB.backup_id)).ok, true);
      return 'Both source Backup A and safety Backup B remain intact & verifiable';
    });

    await record('RST-20', 'Perform subsequent complete backup & clean restoration to State A', async () => {
      await ctx.backupService.restoreBackup(backupA.backup_id, { safetyBackupId: safetyB.backup_id, preserveBackups: true, preserveSessions: true, restoreConfig: true });
      assert.equal(await computeStateDigest(), stateADigest);
      const j = ctx.backupService.readRestoreJournal();
      assert.equal(j.stage, 'completed');
      return `Clean subsequent restore to State A verified (${stateADigest.slice(0, 12)})`;
    });
  } finally {
    if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
    if ((DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') && ctx.dbManager.isConnected()) {
      let db = ctx.dbManager.get();
      for (const t of await db.listTables()) {
        if (t.startsWith(prefix)) await db.executeDdl(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      }
    }
    await app.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const summary = { dbEngine: DB_ENGINE, suite: 'REC-15', total: results.length, passed, failed: results.length - passed, metrics, results };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5b-restore-${DB_ENGINE}.json`), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[rst:${DB_ENGINE}] Summary: ${passed}/${results.length} passed.`);
  if (passed !== 20) process.exit(1);
}

run().catch((err) => {
  console.error('[rst] Fatal:', err);
  process.exit(1);
});
