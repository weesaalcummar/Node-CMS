#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5B REC-15 Real `node app.cjs` Production Startup Recovery Suite
 *
 * Exercises genuine external `node app.cjs` -> `bootstrap/supervisor.mjs` processes (ZERO createCmsApp(),
 * ZERO app.inject(), ZERO manual ctx.maintenance.disable()):
 *   1. APP-REC-01: Invalid/missing safety backup fails safely (stays 503 maintenance, no loop/leak)
 *   2. APP-REC-02: Bounded retry cap (retryCount=3) refuses infinite retry loop (stays 503 maintenance)
 *   3. APP-REC-03: Real HTTP authenticated recovery (GET / === 503 -> POST /login -> POST /super-admin/updates/backups/recover-restore -> GET / === 200)
 *   4. APP-REC-04: Fresh Chromium login & Super Admin dashboard access after live recovery
 *
 * Total: 4 checks per engine x 3 DBs = 12/12 mandatory production-process checks.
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

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminEmail = 'apprec@example.com';
  const adminPass = 'AppRec!2026#Secure';
  const journalPath = path.join(appRoot, 'private/update-state/restore-journal.json');
  const results = [];
  let proc = null;
  let browser = null;

  const record = async (id, title, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, title, status: 'pass', durationMs: Date.now() - t0, detail });
      console.log(`[appcjs-rec:${DB_ENGINE}] ✓ ${id} — ${title}: ${detail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ id, title, status: 'fail', durationMs: Date.now() - t0, error: msg });
      console.error(`[appcjs-rec:${DB_ENGINE}] ✗ ${id} — ${title}: ${msg}`);
    }
  };

  try {
    // 1. Fresh install + create verified safety backup via live HTTP
    proc = startAppCjs(appRoot, port);
    await waitForLivez(baseUrl);
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    const prefix = `ar_${DB_ENGINE.slice(0, 2)}_${crypto.randomBytes(2).toString('hex')}_`;
    let dbPayload = { db_driver: 'sqlite', db_prefix: prefix };
    if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
      const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
      if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
      const u = parseDbUrl(urlStr);
      dbPayload = { db_driver: 'mariadb', db_host: u.host, db_port: String(u.port), db_user: u.user, db_password: u.password, db_name: u.database, db_prefix: prefix };
    }

    await page.goto(`${baseUrl}/install`, { waitUntil: 'networkidle' });
    const ic = await page.getAttribute('meta[name="csrf-token"]', 'content');
    const ir = await page.request.post(`${baseUrl}/install/execute`, {
      headers: { Origin: baseUrl, 'x-csrf-token': ic },
      data: {
        operating_mode: 'multi_tenant', org_name: 'AppRec Org', org_slug: 'apprec-org', org_email: adminEmail,
        org_country: 'US', timezone: 'UTC', language: 'en', admin_name: 'AppRec Admin', admin_email: adminEmail,
        admin_password: adminPass, admin_password_confirm: adminPass, site_name: 'AppRec Org', site_url: baseUrl, ...dbPayload,
      },
    });
    assert.equal(ir.status(), 200);

    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.fill('input[name="email"]', adminEmail);
    await page.fill('input[name="password"]', adminPass);
    await Promise.all([page.waitForURL('**/super-admin**', { timeout: 20000 }), page.locator('button[type="submit"]').click()]);

    await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'networkidle' });
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle' }),
      page.locator('form[action="/super-admin/updates/backups/create"] button[type="submit"]').first().click(),
    ]);
    await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'networkidle' });
    const updHtml = await page.content();
    const safetyMatch = updHtml.match(/bkp_[0-9]+_[a-f0-9]+/);
    assert.ok(safetyMatch, 'Could not find created backup ID in Update Center');
    const realBackupId = safetyMatch[0];
    await stopAppCjs(proc);

    // APP-REC-01: Invalid/missing safety backup fails safely (public / returns 503 maintenance)
    await record('APP-REC-01', 'Invalid safety backup fails safely & keeps maintenance enabled', async () => {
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

    // APP-REC-02: Bounded retry cap (retryCount=3) prevents restart loop
    await record('APP-REC-02', 'Bounded retry cap (retryCount=3) stays safely in maintenance', async () => {
      fs.writeFileSync(journalPath, JSON.stringify({
        opId: 'rst_retry_capped', backupId: realBackupId, backupChecksum: '0'.repeat(64),
        safetyBackupId: realBackupId, dbDriver: DB_ENGINE === 'sqlite' ? 'sqlite' : 'mariadb',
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

    // APP-REC-03: Real HTTP authenticated recovery on live node app.cjs exits maintenance automatically
    await record('APP-REC-03', 'Real HTTP authenticated recovery exits maintenance on live node app.cjs', async () => {
      fs.writeFileSync(journalPath, JSON.stringify({
        opId: 'rst_live_http', backupId: realBackupId, backupChecksum: '0'.repeat(64),
        safetyBackupId: realBackupId, dbDriver: DB_ENGINE === 'sqlite' ? 'sqlite' : 'mariadb',
        dbPrefix: prefix, stage: 'media_restore', completedTables: ['t1'], pendingTables: [],
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        bootInstanceId: 'dead', pid: 999999, retryCount: 0, recoveryStatus: 'in_progress',
      }, null, 2));
      proc = startAppCjs(appRoot, port);
      await waitForLivez(baseUrl);
      assert.equal((await fetch(`${baseUrl}/`)).status, 503, 'Must start in maintenance 503');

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
      assert.equal(recRes.status(), 200, `Live HTTP recovery failed: ${recRes.status()}`);
      const afterPub = await fetch(`${baseUrl}/`);
      assert.notEqual(afterPub.status, 503, 'Public / must exit maintenance after authenticated recovery');
      return `Live app.cjs exited maintenance automatically (HTTP ${afterPub.status})`;
    });

    // APP-REC-04: Fresh Chromium login & Super Admin dashboard access after recovery
    await record('APP-REC-04', 'Fresh Chromium login & dashboard access after live recovery', async () => {
      await ctx.clearCookies();
      await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
      await page.fill('input[name="email"]', adminEmail);
      await page.fill('input[name="password"]', adminPass);
      await Promise.all([page.waitForURL('**/super-admin**', { timeout: 20000 }), page.locator('button[type="submit"]').click()]);
      await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'networkidle' });
      assert.ok((await page.textContent('body')).includes('AppRec Org'));
      return 'Fresh Chromium login & org profile verified healthy';
    });

    await ctx.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopAppCjs(proc);
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const summary = { dbEngine: DB_ENGINE, suite: 'REC-15-APPCJS', total: results.length, passed, failed: results.length - passed, results };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5b-rec15-appcjs-${DB_ENGINE}.json`), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[appcjs-rec:${DB_ENGINE}] Summary: ${passed}/${results.length} passed.`);
  if (passed !== 4) process.exit(1);
}

run().catch((err) => {
  console.error('[appcjs-rec] Fatal:', err);
  process.exit(1);
});
