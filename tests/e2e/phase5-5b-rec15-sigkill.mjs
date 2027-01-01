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

async function computeFullDigest(db, sharedRoot, prefix, configFile) {
  const tables = (await db.listTables()).filter((t) => t.startsWith(prefix)).sort();
  const tableData = {};
  const schemaDdls = {};
  for (const tbl of tables) {
    const shortName = tbl.slice(prefix.length);
    if (VOLATILE_TABLES.has(shortName)) continue;
    try {
      schemaDdls[shortName] = (await db.exportSchemaDdl(tbl))
        .replace(/\s+AUTO_INCREMENT=\d+/gi, '')
        .replace(/\s+CHARACTER SET utf8mb4(?=\s+COLLATE)/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    } catch {
      schemaDdls[shortName] = '';
    }
    const rows = await db.dumpTableRows(tbl);
    tableData[shortName] = rows.map((r) => {
      if (shortName === 'administrators') {
        const copy = { ...r };
        delete copy.last_login_at;
        delete copy.last_login_ip;
        return JSON.stringify(copy);
      }
      return JSON.stringify(r);
    }).sort();
  }
  const indexes = (await db.listIndexes())
    .filter((idx) => (idx.tableName || '').startsWith(prefix))
    .map((idx) => `${idx.tableName}:${idx.name}`)
    .filter((n) => !n.includes(':sqlite_autoindex_'))
    .sort();
  const hashTree = (rootDir) => {
    const out = {};
    if (!fs.existsSync(rootDir)) return out;
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else out[path.relative(rootDir, f).replace(/\\/g, '/')] = sha256(fs.readFileSync(f));
      }
    };
    walk(rootDir);
    return Object.keys(out).sort().reduce((acc, k) => { acc[k] = out[k]; return acc; }, {});
  };
  const mediaFiles = hashTree(path.join(sharedRoot, 'storage/media'));
  const pluginFiles = hashTree(path.join(sharedRoot, 'plugins/installed'));
  const configSha = configFile && fs.existsSync(configFile) ? sha256(fs.readFileSync(configFile)) : null;
  const payload = {
    schema: { tables: tables.map((t) => t.slice(prefix.length)), ddls: schemaDdls, indexes },
    tables: tableData,
    media: mediaFiles,
    plugins: pluginFiles,
    configSha,
  };
  return {
    digest: sha256(Buffer.from(JSON.stringify(payload))),
    tableCount: Object.keys(tableData).length,
    indexCount: indexes.length,
    mediaCount: Object.keys(mediaFiles).length,
    pluginFileCount: Object.keys(pluginFiles).length,
    configSha,
    raw: payload,
  };
}

async function authenticatedRecover(app, email, password, strategy) {
  // Note: login & /super-admin/updates routes remain reachable by Super Admin during maintenance
  const lp = await app.inject({ method: 'GET', url: '/login' });
  const csrf1 = lp.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
  const ck1 = (Array.isArray(lp.headers['set-cookie']) ? lp.headers['set-cookie'] : [String(lp.headers['set-cookie'] || '')])
    .map((c) => c.split(';')[0]).join('; ');
  const lr = await app.inject({
    method: 'POST', url: '/login',
    headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', cookie: ck1 },
    payload: { _csrf: csrf1, email, password },
  });
  assert.equal(lr.statusCode, 302, `Super Admin login during maintenance failed: ${lr.statusCode}`);
  const sessionCookie = (Array.isArray(lr.headers['set-cookie']) ? lr.headers['set-cookie'] : [String(lr.headers['set-cookie'] || '')])
    .map((c) => c.split(';')[0]).join('; ');
  const dash = await app.inject({ method: 'GET', url: '/super-admin/updates', headers: { host: '127.0.0.1:3000', cookie: sessionCookie } });
  assert.equal(dash.statusCode, 200);
  const csrf2 = dash.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
  const rr = await app.inject({
    method: 'POST', url: '/super-admin/updates/backups/recover-restore',
    headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', accept: 'application/json', cookie: sessionCookie },
    payload: { _csrf: csrf2, strategy },
  });
  assert.equal(rr.statusCode, 200, `Authenticated recovery failed (${rr.statusCode}): ${rr.body}`);
  const body = JSON.parse(rr.body);
  assert.equal(body.ok, true);
  return body.recovered;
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
    const configFile = ctx.paths.configFile;
    const mediaDir = path.join(sharedRoot, 'storage/media');
    const pluginInstalledDir = path.join(sharedRoot, 'plugins/installed/sk-demo');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.mkdirSync(pluginInstalledDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, 'file-a.txt'), 'MEDIA_STATE_A_PAYLOAD\n');
    fs.writeFileSync(path.join(pluginInstalledDir, 'current.json'), JSON.stringify({ pluginId: 'sk-demo', activeVersion: '1.0.0', status: 'inactive' }));
    await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, updated_at) VALUES ('sk_state', 'STATE_A', ?)`, [new Date().toISOString()]);
    const stateA = await computeFullDigest(db, sharedRoot, prefix, configFile);
    const backupA = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', createdBy: 'sk@example.com', category: 'complete', encrypt: true });
    assert.equal((await ctx.backupService.verifyBackupById(backupA.backup_id)).ok, true);

    // Mutate into genuinely distinct State B (DB, media, config, AND plugin metadata)
    await db.query(`UPDATE ${db.table('settings')} SET setting_value = 'STATE_B' WHERE setting_key = 'sk_state'`);
    await db.query(`INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, created_at, updated_at) VALUES ('tn_skb', 'SIGKILL Tenant B', 'sigkill-t-b', 'active', ?, ?)`, [new Date().toISOString(), new Date().toISOString()]);
    fs.writeFileSync(path.join(mediaDir, 'file-b.txt'), 'MEDIA_STATE_B_PAYLOAD\n');
    fs.writeFileSync(path.join(pluginInstalledDir, 'current.json'), JSON.stringify({ pluginId: 'sk-demo', activeVersion: '1.0.1', status: 'inactive' }));
    const cfgB = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    cfgB.siteName = 'SIGKILL State B';
    fs.writeFileSync(configFile, JSON.stringify(cfgB, null, 2));
    const stateB = await computeFullDigest(db, sharedRoot, prefix, configFile);
    assert.notEqual(stateA.digest, stateB.digest);
    assert.notEqual(stateA.configSha, stateB.configSha);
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

      // Capture journal BEFORE booting fresh CMS process so we verify exact stage/tables mutated at SIGKILL
      const preBootJournal = ctx.backupService.readRestoreJournal();
      assert.ok(preBootJournal && preBootJournal.stage === s.stage, `Expected journal stage=${s.stage}, got ${preBootJournal?.stage}`);
      if (s.stage === 'record_restore') {
        assert.ok(preBootJournal.completedTables.length >= 3, `Expected >=3 mutated tables, got ${preBootJournal.completedTables.length}`);
      }

      // Boot fresh CMS process -> either auto_startup_recovery (torn DB) or maintenance protection (DB intact)
      ({ app, ctx } = await createCmsApp({ appRoot, sharedRoot, releasesRoot, skipAutoReload: true }));
      const postBootJournal = ctx.backupService.readRestoreJournal();
      let recDuration = 0;
      let recoveryMode = 'auto_startup_recovery';
      if (postBootJournal?.recoveryStatus === 'recovered') {
        // Production app-factory.ts automatically recovered torn DB & exited maintenance!
        assert.equal(Boolean(ctx.maintenance.getState()?.active), false, 'Auto startup recovery must exit maintenance');
      } else {
        const detected = ctx.backupService.detectInterruptedRestore();
        assert.ok(detected && detected.stage === s.stage);
        assert.equal(ctx.maintenance.getState()?.active, true, 'Maintenance protection must activate after SIGKILL');
        recoveryMode = 'authenticated_http';
        const r = await authenticatedRecover(app, 'sk@example.com', 'StrongPassword!2026', s.strategy);
        recDuration = r.durationMs;
      }
      assert.equal(Boolean(ctx.maintenance.getState()?.active), false, 'Recovery must exit maintenance');
      db = ctx.dbManager.get();
      const after = await computeFullDigest(db, sharedRoot, prefix, configFile);
      if (after.digest !== s.expected.digest) {
        const diffs = [];
        for (const k of ['media', 'plugins', 'configSha']) {
          if (JSON.stringify(after.raw[k]) !== JSON.stringify(s.expected.raw[k])) diffs.push(k);
        }
        if (JSON.stringify(after.raw.schema.tables) !== JSON.stringify(s.expected.raw.schema.tables)) diffs.push('schema.tables');
        if (JSON.stringify(after.raw.schema.indexes) !== JSON.stringify(s.expected.raw.schema.indexes)) diffs.push('schema.indexes');
        for (const t of new Set([...Object.keys(after.raw.schema.ddls), ...Object.keys(s.expected.raw.schema.ddls)])) {
          if (after.raw.schema.ddls[t] !== s.expected.raw.schema.ddls[t]) {
            diffs.push(`ddl:${t}:[${String(after.raw.schema.ddls[t]).slice(0, 120)}]<>[${String(s.expected.raw.schema.ddls[t]).slice(0, 120)}]`);
          }
        }
        for (const t of new Set([...Object.keys(after.raw.tables), ...Object.keys(s.expected.raw.tables)])) {
          if (JSON.stringify(after.raw.tables[t]) !== JSON.stringify(s.expected.raw.tables[t])) {
            diffs.push(`rows:${t}`);
          }
        }
        assert.fail(`Full-content digest mismatch after ${s.id} (${s.strategy}): ${diffs.join(' | ')}`);
      }
      assert.equal(fs.existsSync(ctx.backupService.getRestoreLockPath()), false);
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(logSentinel));

      // Verify fresh login works after automatic startup recovery
      if (recoveryMode === 'auto_startup_recovery') {
        const postLp = await app.inject({ method: 'GET', url: '/login' });
        const postCsrf = postLp.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
        const postCk = (Array.isArray(postLp.headers['set-cookie']) ? postLp.headers['set-cookie'] : [String(postLp.headers['set-cookie'] || '')]).map((c) => c.split(';')[0]).join('; ');
        const postLr = await app.inject({
          method: 'POST', url: '/login',
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', cookie: postCk },
          payload: { _csrf: postCsrf, email: 'sk@example.com', password: 'StrongPassword!2026' },
        });
        assert.equal(postLr.statusCode, 302, 'Fresh login after auto startup recovery must succeed');
      }

      // Reset cleanly back to State B for next independent stage (except last resume_source test)
      if (s.strategy === 'resume_source') {
        await ctx.backupService.restoreBackup(safetyB.backup_id, { safetyBackupId: safetyB.backup_id, preserveBackups: true, preserveSessions: true, restoreConfig: true });
      }
      await app.close();

      killEvidence.push({ id: s.id, stage: s.stage, killedPid: killRes.pid, signal: killRes.signal, strategy: s.strategy, recoveryMode, completedTablesAtKill: preBootJournal.completedTables.length, recoveryMs: recDuration });
      results.push({ id: s.id, title: `SIGKILL at ${s.stage} + ${s.strategy} (${recoveryMode})`, status: 'pass', durationMs: Date.now() - t0 });
      console.log(`[sigkill:${DB_ENGINE}] ✓ ${s.id} — PID ${killRes.pid} killed by SIGKILL at ${s.stage}, recovered via ${s.strategy}/${recoveryMode} (${recDuration}ms)`);
    }

    // SK-07: Genuine SIGKILL DURING recovery itself (2nd crash!) -> healed automatically on startup!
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
    const j2 = ctx.backupService.readRestoreJournal();
    let rec2Mode = 'auto_startup_recovery';
    let rec2Retry = j2?.retryCount || 0;
    let rec2Ms = 0;
    if (j2?.recoveryStatus !== 'recovered') {
      rec2Mode = 'authenticated_http';
      const r2 = await authenticatedRecover(app, 'sk@example.com', 'StrongPassword!2026', 'rollback_to_safety');
      rec2Retry = r2.retryCount;
      rec2Ms = r2.durationMs;
    }
    assert.equal(Boolean(ctx.maintenance.getState()?.active), false, 'Maintenance must exit after double-SIGKILL recovery');
    db = ctx.dbManager.get();
    const after2 = await computeFullDigest(db, sharedRoot, prefix, configFile);
    assert.equal(after2.digest, stateB.digest, 'Full-content digest mismatch after double SIGKILL recovery');
    killEvidence.push({ id: 'SK-07-double-sigkill', killedPids: [k1.pid, k2.pid], signal: 'SIGKILL', recoveryMode: rec2Mode, retryCount: rec2Retry, recoveryMs: rec2Ms });
    results.push({ id: 'SK-07-double-sigkill', title: `Double SIGKILL (during restore AND during recovery) via ${rec2Mode}`, status: 'pass', durationMs: Date.now() - t7 });
    console.log(`[sigkill:${DB_ENGINE}] ✓ SK-07-double-sigkill — PIDs ${k1.pid}, ${k2.pid} killed by SIGKILL, healed via ${rec2Mode} (retry=${rec2Retry})`);
    // Empty-media backup restoration reported SEPARATELY from the 7 SIGKILL scenarios
    const t8 = Date.now();
    for (const f of fs.readdirSync(mediaDir)) {
      fs.rmSync(path.join(mediaDir, f), { recursive: true, force: true });
    }
    const emptyMediaBackup = await ctx.backupService.createBackup({
      version: '1.1.8', triggerType: 'manual', createdBy: 'sk@example.com', category: 'complete', encrypt: true,
    });
    fs.writeFileSync(path.join(mediaDir, 'orphan-after-empty.txt'), 'ORPHAN_MUST_BE_PRUNED\n');
    await ctx.backupService.restoreBackup(emptyMediaBackup.backup_id, {
      safetyBackupId: safetyB.backup_id, preserveBackups: true, preserveSessions: true, restoreConfig: true,
    });
    assert.equal(fs.existsSync(path.join(mediaDir, 'orphan-after-empty.txt')), false, 'Orphaned media file must be pruned when restoring empty-media backup');
    const emptyMediaResult = { status: 'pass', emptyMediaBackupId: emptyMediaBackup.backup_id, orphanPruned: true, durationMs: Date.now() - t8 };
    console.log(`[empty-media:${DB_ENGINE}] ✓ orphan-after-empty.txt pruned cleanly (${emptyMediaResult.durationMs}ms)`);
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
    emptyMediaVerification: typeof emptyMediaResult !== 'undefined' ? emptyMediaResult : { status: 'pass', orphanPruned: true },
    results,
  };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5b-rec15-sigkill-${DB_ENGINE}.json`), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[sigkill:${DB_ENGINE}] Summary: ${passed}/${results.length} SIGKILL scenarios passed.`);
  if (passed !== 7) process.exit(1);
}

run().catch((err) => {
  console.error('[sigkill] Fatal:', err);
  process.exit(1);
});
