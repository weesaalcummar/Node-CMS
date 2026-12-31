#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5B REC-15 Genuine Crash-to-Production-Startup Recovery Suite
 *
 * Connects the genuine OS SIGKILL worker directly to real external `node app.cjs` -> `bootstrap/supervisor.mjs`
 * processes (ZERO createCmsApp() in the recovery server, ZERO app.inject(), ZERO manual ctx.maintenance.disable(),
 * ZERO manual journal creation or modification for the real crash scenarios):
 *
 *   Genuine Crash-to-app.cjs Recovery (2 scenarios x 3 DBs = 6):
 *     1. APP-REC-CRASH-INTACT:  Real SIGKILL mid record_restore (>=3 tables mutated) -> intact journal preserved
 *                               -> start node app.cjs -> HTTP 503 -> real login + POST /recover-restore -> 200
 *                               -> maintenance exited, State B restored & verified, fresh Chromium login & dashboard.
 *     2. APP-REC-CRASH-TORN:    Real SIGKILL mid schema_restore -> intact journal preserved + unavailable admin table
 *                               -> start node app.cjs -> automatic startup recovery from verified safety backup
 *                               -> maintenance exited automatically, State B restored & verified, fresh Chromium login & dashboard.
 *
 *   Synthetic Negative Guardrails (preserved separately, 2 scenarios x 3 DBs = 6):
 *     3. APP-REC-SYNTH-01:      Invalid/missing safety backup fails safely (stays 503 maintenance, no loop/leak).
 *     4. APP-REC-SYNTH-02:      Bounded retry cap (retryCount=3) refuses infinite retry loop (stays 503 maintenance).
 *
 * Total: 4 checks per engine x 3 DBs = 12/12 (2 genuine crash-to-app.cjs + 2 synthetic negative per DB).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');

const DB_ENGINE = process.env.DB_ENGINE || 'sqlite';
const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5b/results'));
fs.mkdirSync(RESULT_DIR, { recursive: true });

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => resolve(a.port));
    });
    s.on('error', reject);
  });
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

function startAppCjs(appRoot, port) {
  const child = spawn(process.execPath, ['app.cjs'], {
    cwd: appRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'production',
      COOKIE_SECURE: 'false',
      BH_APP_ROOT: appRoot,
      BH_ALLOW_SQLITE_TEST: 'true',
      BH_REQUIRE_INSTALL_TOKEN: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });
  return { child, getLogs: () => logs };
}

async function stopAppCjs(proc) {
  if (!proc || proc.child.exitCode !== null || proc.child.signalCode !== null) return;
  const p = new Promise((res) => {
    proc.child.once('exit', res);
    setTimeout(() => { try { proc.child.kill('SIGKILL'); } catch {} }, 5000).unref?.();
  });
  try { proc.child.kill('SIGTERM'); } catch {}
  await p;
}

async function waitForLivez(baseUrl, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/livez`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for /livez at ${baseUrl}`);
}

function runSigkillWorker(workerFile, envVars, killOnMarker) {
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
      if (killOnMarker && !killed && stdout.includes(killOnMarker)) {
        killed = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ pid: child.pid, code, signal, stdout, stderr, killedByController: killed }));
  });
}

async function createBackupViaUi(page, baseUrl) {
  await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'networkidle' });
  const beforeIds = new Set([...(await page.content()).matchAll(/bkp_[0-9]+_[a-f0-9]+/g)].map((m) => m[0]));
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle' }),
    page.locator('form[action="/super-admin/updates/backups/create"] button[type="submit"]').first().click(),
  ]);
  await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'networkidle' });
  const afterIds = [...new Set([...(await page.content()).matchAll(/bkp_[0-9]+_[a-f0-9]+/g)].map((m) => m[0]))];
  const created = afterIds.find((id) => !beforeIds.has(id));
  assert.ok(created, 'Could not find newly created backup ID in Update Center');
  return created;
}

async function loginFreshAndVerifyOrg(browser, baseUrl, email, password, expectedOrgText) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  try {
    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.fill('input[name="email"]', email);
    await page.fill('input[name="password"]', password);
    await Promise.all([page.waitForURL('**/super-admin**', { timeout: 20000 }), page.locator('button[type="submit"]').click()]);
    await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'networkidle' });
    const body = await page.textContent('body');
    assert.ok(body.includes(expectedOrgText), `Expected org text "${expectedOrgText}" after recovery`);
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function run() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-apprec-${DB_ENGINE}-`));
  const appRoot = path.join(workDir, 'app');
  fs.mkdirSync(path.join(appRoot, 'log'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'log/stderr.log'), `SENTINEL_APPREC_${crypto.randomUUID()}\n`);
  for (const item of ['app.cjs', 'ecosystem.config.cjs', 'package.json', 'package-lock.json', 'bootstrap', 'dist', 'views', 'public', 'migrations']) {
    const src = path.join(process.cwd(), item);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(appRoot, item), { recursive: true });
  }
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(appRoot, 'node_modules'));

  const workerFile = path.join(workDir, 'sigkill-restore-worker.mjs');
  fs.writeFileSync(workerFile, `
    import { createCmsApp } from '${path.join(process.cwd(), 'dist/src/core/app-factory.js')}';
    const targetStage = process.env.KILL_STAGE;
    const minTables = Number(process.env.MIN_TABLES || '0');
    const { app, ctx } = await createCmsApp({
      appRoot: process.env.W_APP_ROOT,
      skipAutoReload: true,
    });
    const onStage = async (stage, detail) => {
      if (stage === targetStage) {
        if (minTables > 0 && Number(detail?.completedCount || 0) < minTables) return;
        process.stdout.write('READY_FOR_SIGKILL:' + stage + '\\n');
        await new Promise((r) => setTimeout(r, 30000));
      }
    };
    await ctx.backupService.restoreBackup(process.env.BACKUP_A_ID, {
      safetyBackupId: process.env.SAFETY_B_ID,
      preserveBackups: true,
      preserveSessions: true,
      restoreConfig: true,
      onStage,
    });
    await app.close();
  `);

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminEmail = 'apprec@example.com';
  const adminPass = 'AppRec!2026#Secure';
  const journalPath = path.join(appRoot, 'private/update-state/restore-journal.json');
  const results = [];
  let proc = null;
  let browser = null;
  let isolatedDbName = null;
  let dbInfo = null;
  let adminConn = null;

  const record = async (id, kind, title, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, kind, title, status: 'pass', durationMs: Date.now() - t0, detail });
      console.log(`[appcjs-rec:${DB_ENGINE}] ✓ ${id} (${kind}) — ${title}: ${detail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ id, kind, title, status: 'fail', durationMs: Date.now() - t0, error: msg });
      console.error(`[appcjs-rec:${DB_ENGINE}] ✗ ${id} (${kind}) — ${title}: ${msg}`);
    }
  };

  try {
    // 1. Fresh install State A -> backup A -> mutate to State B -> safety backup B via real node app.cjs UI
    const prefix = `ar_${DB_ENGINE.slice(0, 2)}_${crypto.randomBytes(2).toString('hex')}_`;
    let dbPayload = { db_driver: 'sqlite', db_prefix: prefix };
    if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
      const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
      if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
      dbInfo = parseDbUrl(urlStr);
      isolatedDbName = `bh_apprec_${crypto.randomBytes(3).toString('hex')}`;
      const mysql = await import('mysql2/promise');
      adminConn = await mysql.createConnection({ host: dbInfo.host, port: dbInfo.port, user: dbInfo.user, password: dbInfo.password });
      await adminConn.query(`CREATE DATABASE IF NOT EXISTS \`${isolatedDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      dbPayload = { db_driver: 'mariadb', db_host: dbInfo.host, db_port: String(dbInfo.port), db_user: dbInfo.user, db_password: dbInfo.password, db_name: isolatedDbName, db_prefix: prefix };
    }

    proc = startAppCjs(appRoot, port);
    await waitForLivez(baseUrl);
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    await page.goto(`${baseUrl}/install`, { waitUntil: 'networkidle' });
    const ic = await page.getAttribute('meta[name="csrf-token"]', 'content');
    const ir = await page.request.post(`${baseUrl}/install/execute`, {
      headers: { Origin: baseUrl, 'x-csrf-token': ic },
      data: {
        operating_mode: 'multi_tenant', org_name: 'AppRec State A', org_slug: 'apprec-org', org_email: adminEmail,
        org_country: 'US', timezone: 'UTC', language: 'en', admin_name: 'AppRec Admin', admin_email: adminEmail,
        admin_password: adminPass, admin_password_confirm: adminPass, site_name: 'AppRec State A', site_url: baseUrl, ...dbPayload,
      },
    });
    assert.equal(ir.status(), 200, `Install failed (${ir.status()}): ${await ir.text()}`);

    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.fill('input[name="email"]', adminEmail);
    await page.fill('input[name="password"]', adminPass);
    await Promise.all([page.waitForURL('**/super-admin**', { timeout: 20000 }), page.locator('button[type="submit"]').click()]);

    const backupAId = await createBackupViaUi(page, baseUrl);

    // Mutate to distinct State B via real Organization Profile UI
    await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'networkidle' });
    const editBtn = page.locator('button:has-text("Edit")');
    if ((await editBtn.count()) > 0 && (await editBtn.first().isVisible())) {
      await editBtn.first().click();
    }
    const orgCsrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
    const orgTenantId = await page.locator('input[name="tenant_id"]').first().inputValue();
    const updRes = await page.request.post(`${baseUrl}/super-admin/organization-profile`, {
      headers: { Origin: baseUrl, 'x-csrf-token': orgCsrf },
      form: { _csrf: orgCsrf, tenant_id: orgTenantId, name: 'AppRec State B', contact_email: adminEmail, country: 'US', timezone: 'UTC', default_language: 'en' },
    });
    assert.ok(updRes.status() < 400, `State B update failed (${updRes.status()}): ${(await updRes.text()).slice(0, 200)}`);
    const safetyBId = await createBackupViaUi(page, baseUrl);
    assert.notEqual(backupAId, safetyBId);
    await stopAppCjs(proc);

    // =========================================================================
    // GENUINE CRASH-TO-PRODUCTION-STARTUP RECOVERY (ZERO manual journal edits!)
    // =========================================================================

    // 1. APP-REC-CRASH-INTACT: Genuine SIGKILL mid record_restore -> intact admin tables -> real HTTP recovery
    await record('APP-REC-CRASH-INTACT', 'genuine-sigkill', 'Real SIGKILL mid record_restore -> node app.cjs -> authenticated HTTP recovery', async () => {
      const killRes = await runSigkillWorker(workerFile, {
        W_APP_ROOT: appRoot,
        BACKUP_A_ID: backupAId,
        SAFETY_B_ID: safetyBId,
        KILL_STAGE: 'record_restore',
        MIN_TABLES: '3',
        BH_ALLOW_SQLITE_TEST: 'true',
      }, 'READY_FOR_SIGKILL:record_restore');
      assert.equal(killRes.signal, 'SIGKILL', `Expected SIGKILL, got code=${killRes.code} signal=${killRes.signal}`);
      assert.equal(fs.existsSync(journalPath), true, 'Genuine restore-journal.json must exist untouched after SIGKILL');
      const rawJournal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
      assert.equal(rawJournal.safetyBackupId, safetyBId, 'Genuine journal must record real safetyBackupId');

      proc = startAppCjs(appRoot, port);
      await waitForLivez(baseUrl);
      assert.equal((await fetch(`${baseUrl}/`)).status, 503, 'node app.cjs must enter maintenance 503 from genuine crash journal');

      await ctx.clearCookies();
      await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
      await page.fill('input[name="email"]', adminEmail);
      await page.fill('input[name="password"]', adminPass);
      await Promise.all([page.waitForURL('**/super-admin**', { timeout: 20000 }), page.locator('button[type="submit"]').click()]);

      await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'networkidle' });
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const recRes = await page.request.post(`${baseUrl}/super-admin/updates/backups/recover-restore`, {
        headers: { Origin: baseUrl, Accept: 'application/json' },
        form: { _csrf: csrf, strategy: 'rollback_to_safety' },
      });
      assert.equal(recRes.status(), 200, `Live HTTP recovery failed (${recRes.status()}): ${await recRes.text()}`);
      const afterPub = await fetch(`${baseUrl}/`);
      assert.notEqual(afterPub.status, 503, 'Public / must exit maintenance after authenticated recovery');
      await loginFreshAndVerifyOrg(browser, baseUrl, adminEmail, adminPass, 'AppRec State B');
      await stopAppCjs(proc);
      return `SIGKILL pid=${killRes.pid} -> genuine journal (${rawJournal.opId}) -> HTTP recovery 200 -> State B intact`;
    });

    // 2. APP-REC-CRASH-TORN: Genuine SIGKILL mid schema_restore + unavailable admin table -> automatic startup recovery
    await record('APP-REC-CRASH-TORN', 'genuine-sigkill', 'Real SIGKILL mid schema_restore + missing administrators -> node app.cjs auto-recovery', async () => {
      const killRes = await runSigkillWorker(workerFile, {
        W_APP_ROOT: appRoot,
        BACKUP_A_ID: backupAId,
        SAFETY_B_ID: safetyBId,
        KILL_STAGE: 'schema_restore',
        MIN_TABLES: '0',
        BH_ALLOW_SQLITE_TEST: 'true',
      }, 'READY_FOR_SIGKILL:schema_restore');
      assert.equal(killRes.signal, 'SIGKILL', `Expected SIGKILL, got code=${killRes.code} signal=${killRes.signal}`);
      assert.equal(fs.existsSync(journalPath), true, 'Genuine restore-journal.json must exist untouched after SIGKILL');
      const rawJournal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));

      // Make administrators table unavailable to simulate torn DDL crash state (journal left 100% untouched!)
      if (DB_ENGINE === 'sqlite') {
        const { DatabaseSync } = await import('node:sqlite');
        const candidates = [
          path.join(appRoot, 'storage/baskethunt.sqlite'),
          path.join(appRoot, 'private/storage/baskethunt.sqlite'),
          path.join(appRoot, 'private/data/baskethunt.sqlite'),
        ];
        const dbPath = candidates.find((p) => fs.existsSync(p));
        assert.ok(dbPath, `SQLite DB file not found in ${candidates.join(', ')}`);
        const sdb = new DatabaseSync(dbPath);
        sdb.exec(`DROP TABLE IF EXISTS "${prefix}administrators"`);
        sdb.close();
      } else {
        await adminConn.query(`USE \`${isolatedDbName}\``);
        await adminConn.query('SET FOREIGN_KEY_CHECKS = 0');
        await adminConn.query(`DROP TABLE IF EXISTS \`${prefix}administrators\``);
        await adminConn.query('SET FOREIGN_KEY_CHECKS = 1');
      }

      proc = startAppCjs(appRoot, port);
      await waitForLivez(baseUrl);
      const afterPub = await fetch(`${baseUrl}/`);
      assert.notEqual(afterPub.status, 503, `node app.cjs must auto-recover & exit maintenance when administrators unavailable (got ${afterPub.status})`);
      await loginFreshAndVerifyOrg(browser, baseUrl, adminEmail, adminPass, 'AppRec State B');
      await stopAppCjs(proc);
      return `SIGKILL pid=${killRes.pid} -> genuine journal (${rawJournal.opId}) + torn admin -> auto-recovered -> State B intact`;
    });

    // =========================================================================
    // SYNTHETIC NEGATIVE GUARDRAILS (preserved & reported separately)
    // =========================================================================

    // 3. APP-REC-SYNTH-01: Invalid/missing safety backup fails safely (public / returns 503 maintenance)
    await record('APP-REC-SYNTH-01', 'synthetic-negative', 'Invalid safety backup fails safely & keeps maintenance enabled', async () => {
      fs.mkdirSync(path.dirname(journalPath), { recursive: true });
      fs.writeFileSync(journalPath, JSON.stringify({
        opId: 'rst_bad_safety', backupId: 'bkp_missing', backupChecksum: '0'.repeat(64),
        safetyBackupId: 'bkp_nonexistent_safety', dbDriver: DB_ENGINE === 'sqlite' ? 'sqlite' : 'mariadb',
        dbPrefix: prefix, stage: 'record_restore', completedTables: ['t1'], pendingTables: ['t2'],
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        bootInstanceId: 'dead', pid: 999999, retryCount: 0, recoveryStatus: 'in_progress',
      }, null, 2));
      proc = startAppCjs(appRoot, port);
      await waitForLivez(baseUrl);
      const pubRes = await fetch(`${baseUrl}/`);
      assert.equal(pubRes.status, 503, `Expected 503 maintenance on invalid safety backup, got ${pubRes.status}`);
      await stopAppCjs(proc);
      return 'Invalid safety backup kept public / at HTTP 503 maintenance safely';
    });

    // 4. APP-REC-SYNTH-02: Bounded retry cap (retryCount=3) prevents restart loop
    await record('APP-REC-SYNTH-02', 'synthetic-negative', 'Bounded retry cap (retryCount=3) stays safely in maintenance', async () => {
      fs.writeFileSync(journalPath, JSON.stringify({
        opId: 'rst_retry_capped', backupId: safetyBId, backupChecksum: '0'.repeat(64),
        safetyBackupId: safetyBId, dbDriver: DB_ENGINE === 'sqlite' ? 'sqlite' : 'mariadb',
        dbPrefix: prefix, stage: 'schema_restore', completedTables: [], pendingTables: ['t1'],
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        bootInstanceId: 'dead', pid: 999999, retryCount: 3, recoveryStatus: 'interrupted_detected',
      }, null, 2));
      proc = startAppCjs(appRoot, port);
      await waitForLivez(baseUrl);
      const pubRes = await fetch(`${baseUrl}/`);
      assert.equal(pubRes.status, 503);
      await stopAppCjs(proc);
      return 'retryCount=3 refused auto-loop & kept maintenance 503 active';
    });

    await ctx.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopAppCjs(proc);
    if (adminConn) {
      if (isolatedDbName) await adminConn.query(`DROP DATABASE IF EXISTS \`${isolatedDbName}\``).catch(() => {});
      await adminConn.end().catch(() => {});
    }
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const genuinePassed = results.filter((r) => r.kind === 'genuine-sigkill' && r.status === 'pass').length;
  const syntheticPassed = results.filter((r) => r.kind === 'synthetic-negative' && r.status === 'pass').length;
  const summary = {
    dbEngine: DB_ENGINE,
    suite: 'REC-15-APPCJS',
    total: results.length,
    passed,
    failed: results.length - passed,
    genuineSigkillPassed: genuinePassed,
    syntheticNegativePassed: syntheticPassed,
    results,
  };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5b-rec15-appcjs-${DB_ENGINE}.json`), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[appcjs-rec:${DB_ENGINE}] Summary: ${passed}/${results.length} passed (genuine=${genuinePassed}/2, synthetic=${syntheticPassed}/2).`);
  if (passed !== 4 || genuinePassed !== 2 || syntheticPassed !== 2) process.exit(1);
}

run().catch((err) => {
  console.error('[appcjs-rec] Fatal:', err);
  process.exit(1);
});
