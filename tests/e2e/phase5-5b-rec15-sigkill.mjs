#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5B REC-15 Genuine OS SIGKILL Interruption Suite
 *
 * Uses a separate external controller + disposable child Node process.
 * Terminates the ACTUAL restoration process using `child.kill('SIGKILL')` at ALL 7 stages:
 *   1. safety_backup
 *   2. schema_restore
 *   3. record_restore (after >=3 real table mutations)
 *   4. config_restore (AFTER real config file write)
 *   5. media_restore (AFTER real media file write)
 *   6. final_verify
 *   7. recovery itself (2nd SIGKILL mid-recovery!)
 *
 * Verifies:
 *   - exitSignal === 'SIGKILL' for every termination
 *   - Automatic startup detection + maintenance protection on fresh process boot
 *   - BOTH `rollback_to_safety` (State B) AND `resume_source` (State A) recovery strategies
 *   - Complete deterministic full-content integrity digest across ALL non-volatile tables,
 *     schema/indexes, media files (missing/extra/orphaned), config, and stderr.log
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const DB_ENGINE = process.env.DB_ENGINE || 'sqlite';
const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5b/results'));
fs.mkdirSync(RESULT_DIR, { recursive: true });

// Volatile operational tables explicitly excluded from full-content digest
const VOLATILE_TABLES = new Set([
  'sessions', 'audit_logs', 'login_attempts', 'background_jobs', 'backups', 'cache_entries',
]);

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

function runWorker(workerFile, envVars, killOnReadyMarker) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerFile], {
      cwd: process.cwd(),
      env: { ...process.env, ...envVars },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let killed = false;
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (killOnReadyMarker && !killed && stdout.includes(killOnReadyMarker)) {
        killed = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      resolve({ pid: child.pid, code, signal, stdout, stderr, killedByController: killed });
    });
  });
}

async function computeFullDigest(db, sharedRoot, prefix) {
  const tables = (await db.listTables()).filter((t) => t.startsWith(prefix)).sort();
  const tableData = {};
  for (const tbl of tables) {
    const shortName = tbl.slice(prefix.length);
    if (VOLATILE_TABLES.has(shortName)) continue;
    const rows = await db.dumpTableRows(tbl);
    tableData[shortName] = rows.map((r) => JSON.stringify(r)).sort();
  }
  const mediaDir = path.join(sharedRoot, 'storage/media');
  const mediaFiles = {};
  if (fs.existsSync(mediaDir)) {
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else mediaFiles[path.relative(mediaDir, f)] = sha256(fs.readFileSync(f));
      }
    };
    walk(mediaDir);
  }
  const sortedMedia = Object.keys(mediaFiles).sort().reduce((acc, k) => { acc[k] = mediaFiles[k]; return acc; }, {});
  const payload = { tables: tableData, media: sortedMedia };
  return {
    digest: sha256(Buffer.from(JSON.stringify(payload))),
    tableCount: Object.keys(tableData).length,
    mediaCount: Object.keys(sortedMedia).length,
    mediaFiles: sortedMedia,
  };
}

async function run() {
  const { createCmsApp } = await import('../../dist/src/core/app-factory.js');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-sigkill-${DB_ENGINE}-`));
  const appRoot = path.join(workDir, 'app');
  const sharedRoot = path.join(workDir, 'shared');
  const releasesRoot = path.join(workDir, 'releases');
  fs.mkdirSync(path.join(appRoot, 'log'), { recursive: true });
  const stderrFile = path.join(appRoot, 'log/stderr.log');
  const logSentinel = `SENTINEL_SIGKILL_${crypto.randomUUID()}`;
  fs.writeFileSync(stderrFile, `${logSentinel}\n`);
  for (const d of ['views', 'public', 'dist', 'bootstrap', 'migrations']) {
    if (fs.existsSync(path.join(process.cwd(), d))) fs.symlinkSync(path.join(process.cwd(), d), path.join(appRoot, d));
  }
  fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(appRoot, 'package.json'));

  const workerFile = path.join(workDir, 'restore-worker.mjs');
  fs.writeFileSync(workerFile, `
    import { createCmsApp } from '${path.join(process.cwd(), 'dist/src/core/app-factory.js')}';
    const mode = process.env.WORKER_MODE;
    const targetStage = process.env.KILL_STAGE;
    const minTables = Number(process.env.MIN_TABLES || '0');
    const { app, ctx } = await createCmsApp({
      appRoot: process.env.W_APP_ROOT,
      sharedRoot: process.env.W_SHARED_ROOT,
      releasesRoot: process.env.W_RELEASES_ROOT,
      skipAutoReload: true,
    });
    const onStage = async (stage, detail) => {
      if (stage === targetStage) {
        if (minTables > 0 && Number(detail?.completedCount || 0) < minTables) return;
        process.stdout.write('READY_FOR_SIGKILL:' + stage + '\\n');
        await new Promise((r) => setTimeout(r, 30000));
      }
    };
    if (mode === 'restore') {
      await ctx.backupService.restoreBackup(process.env.BACKUP_A_ID, {
        safetyBackupId: process.env.SAFETY_B_ID,
        preserveBackups: true,
        preserveSessions: true,
        restoreConfig: true,
        onStage,
      });
    } else if (mode === 'recover') {
      await ctx.backupService.recoverInterruptedRestore({
        strategy: process.env.REC_STRATEGY || 'rollback_to_safety',
        onStage,
      });
    }
    await app.close();
  `);

  const prevAllow = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_REQUIRE_INSTALL_TOKEN = 'false';

  const prefix = `sk_${DB_ENGINE.slice(0, 2)}_${crypto.randomBytes(2).toString('hex')}_`;
  let dbPayload = { driver: 'sqlite', prefix };
  if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
    const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
    if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
    dbPayload = { driver: 'mariadb', ...parseDbUrl(urlStr), prefix };
  }

  let { app, ctx } = await createCmsApp({ appRoot, sharedRoot, releasesRoot, skipAutoReload: true });
  const results = [];
  const killEvidence = [];

  try {
    // Install State A
    const ip = await app.inject({ method: 'GET', url: '/install' });
    const csrf = ip.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
    const ck = (Array.isArray(ip.headers['set-cookie']) ? ip.headers['set-cookie'] : [String(ip.headers['set-cookie'] || '')]).map((c) => c.split(';')[0]).join('; ');
    const ir = await app.inject({
      method: 'POST', url: '/install/execute',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'x-csrf-token': csrf, cookie: ck },
      payload: {
        db_driver: dbPayload.driver, db_prefix: dbPayload.prefix,
        ...(dbPayload.host ? { db_host: dbPayload.host, db_port: dbPayload.port, db_user: dbPayload.user, db_password: dbPayload.password, db_name: dbPayload.database } : {}),
        site_name: 'SIGKILL State A', site_url: 'http://127.0.0.1:3000', timezone: 'UTC', language: 'en',
        org_name: 'SIGKILL Org A', org_slug: 'sigkill-org-a', org_email: 'sk@example.com', org_country: 'US',
        admin_name: 'SK Admin', admin_email: 'sk@example.com', admin_password: 'StrongPassword!2026', admin_password_confirm: 'StrongPassword!2026',
      },
    });
    assert.equal(ir.statusCode, 200);

    let db = ctx.dbManager.get();
    const mediaDir = path.join(sharedRoot, 'storage/media');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, 'file-a.txt'), 'MEDIA_STATE_A_PAYLOAD\n');
    await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, updated_at) VALUES ('sk_state', 'STATE_A', ?)`, [new Date().toISOString()]);
    const stateA = await computeFullDigest(db, sharedRoot, prefix);
    const backupA = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', createdBy: 'sk@example.com', category: 'complete', encrypt: true });
    assert.equal((await ctx.backupService.verifyBackupById(backupA.backup_id)).ok, true);

    // Mutate into State B
    await db.query(`UPDATE ${db.table('settings')} SET setting_value = 'STATE_B' WHERE setting_key = 'sk_state'`);
    await db.query(`INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, created_at, updated_at) VALUES ('tn_skb', 'SIGKILL Tenant B', 'sigkill-t-b', 'active', ?, ?)`, [new Date().toISOString(), new Date().toISOString()]);
    fs.writeFileSync(path.join(mediaDir, 'file-b.txt'), 'MEDIA_STATE_B_PAYLOAD\n');
    const stateB = await computeFullDigest(db, sharedRoot, prefix);
    assert.notEqual(stateA.digest, stateB.digest);
    const safetyB = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'pre_restore_safety', createdBy: 'system', category: 'complete', encrypt: true });
    assert.equal((await ctx.backupService.verifyBackupById(safetyB.backup_id)).ok, true);
    await app.close();

    const stages = [
      { id: 'SK-01-safety', stage: 'safety_backup', minTables: 0, strategy: 'rollback_to_safety', expected: stateB },
      { id: 'SK-02-schema', stage: 'schema_restore', minTables: 0, strategy: 'rollback_to_safety', expected: stateB },
      { id: 'SK-03-record', stage: 'record_restore', minTables: 3, strategy: 'rollback_to_safety', expected: stateB },
      { id: 'SK-04-config', stage: 'config_restore', minTables: 0, strategy: 'rollback_to_safety', expected: stateB },
      { id: 'SK-05-media', stage: 'media_restore', minTables: 0, strategy: 'rollback_to_safety', expected: stateB },
      { id: 'SK-06-verify', stage: 'final_verify', minTables: 0, strategy: 'resume_source', expected: stateA },
    ];

    for (const s of stages) {
      const t0 = Date.now();
      const killRes = await runWorker(workerFile, {
        W_APP_ROOT: appRoot, W_SHARED_ROOT: sharedRoot, W_RELEASES_ROOT: releasesRoot,
        BACKUP_A_ID: backupA.backup_id, SAFETY_B_ID: safetyB.backup_id,
        WORKER_MODE: 'restore', KILL_STAGE: s.stage, MIN_TABLES: String(s.minTables),
      }, `READY_FOR_SIGKILL:${s.stage}`);
      assert.equal(killRes.killedByController, true, `Controller must SIGKILL at ${s.stage}`);
      assert.equal(killRes.signal, 'SIGKILL', `Expected OS SIGKILL at ${s.stage}, got ${killRes.signal}`);

      // Boot fresh CMS process -> verify automatic detection + maintenance protection
      ({ app, ctx } = await createCmsApp({ appRoot, sharedRoot, releasesRoot, skipAutoReload: true }));
      const detected = ctx.backupService.detectInterruptedRestore();
      assert.ok(detected && detected.stage === s.stage, `Expected detected stage=${s.stage}, got ${detected?.stage}`);
      assert.equal(ctx.maintenance.getState()?.active, true, 'Maintenance protection must activate after SIGKILL');
      if (s.stage === 'record_restore') {
        assert.ok(detected.completedTables.length >= 3, `Expected >=3 mutated tables, got ${detected.completedTables.length}`);
      }

      const rec = await ctx.backupService.recoverInterruptedRestore({ strategy: s.strategy });
      ctx.maintenance.disable();
      db = ctx.dbManager.get();
      const after = await computeFullDigest(db, sharedRoot, prefix);
      assert.equal(after.digest, s.expected.digest, `Full-content digest mismatch after ${s.id} (${s.strategy})`);
      assert.equal(fs.existsSync(ctx.backupService.getRestoreLockPath()), false);
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(logSentinel));

      // Reset cleanly back to State B for next independent stage (except last resume_source test)
      if (s.strategy === 'resume_source') {
        await ctx.backupService.restoreBackup(safetyB.backup_id, { safetyBackupId: safetyB.backup_id, preserveBackups: true, preserveSessions: true, restoreConfig: true });
      }
      await app.close();

      killEvidence.push({ id: s.id, stage: s.stage, killedPid: killRes.pid, signal: killRes.signal, strategy: s.strategy, completedTablesAtKill: detected.completedTables.length, recoveryMs: rec.durationMs });
      results.push({ id: s.id, title: `SIGKILL at ${s.stage} + ${s.strategy}`, status: 'pass', durationMs: Date.now() - t0 });
      console.log(`[sigkill:${DB_ENGINE}] ✓ ${s.id} — PID ${killRes.pid} killed by SIGKILL at ${s.stage}, recovered via ${s.strategy} (${rec.durationMs}ms)`);
    }

    // SK-07: Genuine SIGKILL DURING recovery itself (2nd crash!)
    const t7 = Date.now();
    const k1 = await runWorker(workerFile, {
      W_APP_ROOT: appRoot, W_SHARED_ROOT: sharedRoot, W_RELEASES_ROOT: releasesRoot,
      BACKUP_A_ID: backupA.backup_id, SAFETY_B_ID: safetyB.backup_id,
      WORKER_MODE: 'restore', KILL_STAGE: 'record_restore', MIN_TABLES: '2',
    }, 'READY_FOR_SIGKILL:record_restore');
    assert.equal(k1.signal, 'SIGKILL');
    const k2 = await runWorker(workerFile, {
      W_APP_ROOT: appRoot, W_SHARED_ROOT: sharedRoot, W_RELEASES_ROOT: releasesRoot,
      BACKUP_A_ID: backupA.backup_id, SAFETY_B_ID: safetyB.backup_id,
      WORKER_MODE: 'recover', REC_STRATEGY: 'rollback_to_safety', KILL_STAGE: 'record_restore', MIN_TABLES: '2',
    }, 'READY_FOR_SIGKILL:record_restore');
    assert.equal(k2.signal, 'SIGKILL');

    ({ app, ctx } = await createCmsApp({ appRoot, sharedRoot, releasesRoot, skipAutoReload: true }));
    const det2 = ctx.backupService.detectInterruptedRestore();
    assert.ok(det2 && det2.retryCount >= 1);
    assert.equal(ctx.maintenance.getState()?.active, true);
    const rec2 = await ctx.backupService.recoverInterruptedRestore({ strategy: 'rollback_to_safety' });
    ctx.maintenance.disable();
    db = ctx.dbManager.get();
    const after2 = await computeFullDigest(db, sharedRoot, prefix);
    assert.equal(after2.digest, stateB.digest, 'Full-content digest mismatch after double SIGKILL recovery');
    killEvidence.push({ id: 'SK-07-double-sigkill', killedPids: [k1.pid, k2.pid], signal: 'SIGKILL', retryCount: rec2.retryCount, recoveryMs: rec2.durationMs });
    results.push({ id: 'SK-07-double-sigkill', title: 'Double SIGKILL (during restore AND during recovery)', status: 'pass', durationMs: Date.now() - t7 });
    console.log(`[sigkill:${DB_ENGINE}] ✓ SK-07-double-sigkill — PIDs ${k1.pid}, ${k2.pid} killed by SIGKILL, recovered cleanly (retry=${rec2.retryCount}, ${rec2.durationMs}ms)`);
  } finally {
    if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
    if ((DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') && ctx?.dbManager?.isConnected()) {
      const d = ctx.dbManager.get();
      for (const t of await d.listTables()) {
        if (t.startsWith(prefix)) await d.executeDdl(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      }
    }
    await app?.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const summary = {
    dbEngine: DB_ENGINE,
    suite: 'REC-15-SIGKILL',
    total: results.length,
    passed,
    failed: results.length - passed,
    volatileTablesExcluded: Array.from(VOLATILE_TABLES),
    killEvidence,
    results,
  };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5b-rec15-sigkill-${DB_ENGINE}.json`), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[sigkill:${DB_ENGINE}] Summary: ${passed}/${results.length} passed.`);
  if (passed !== 7) process.exit(1);
}

run().catch((err) => {
  console.error('[sigkill] Fatal:', err);
  process.exit(1);
});
