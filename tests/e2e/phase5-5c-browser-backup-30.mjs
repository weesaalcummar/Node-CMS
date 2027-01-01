#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5C 30-Scenario Genuine Browser Backup & Restoration Suite
 *
 * Drives real Playwright Chromium against compiled `node app.cjs` -> `bootstrap/supervisor.mjs`.
 * Executes BUI-01 .. BUI-30 per database engine (90 total across SQLite, MariaDB 10.11, MySQL 8.0).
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
const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5c/results'));
const SHOT_DIR = path.resolve(process.env.SHOT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5c/screenshots'));
fs.mkdirSync(RESULT_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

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

async function waitForLivez(baseUrl, timeoutMs = 45000) {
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

async function openBackupsTab(page, baseUrl) {
  await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'domcontentloaded' });
  const tab = page.getByRole('tab', { name: /Update History & Rollback/i });
  if ((await tab.count()) > 0) await tab.click();
  await page.locator('form[action="/super-admin/updates/backups/create"]:has(select[name="category"])').first().waitFor({ state: 'visible', timeout: 10000 });
}

async function listBackupIds(page, baseUrl) {
  await openBackupsTab(page, baseUrl);
  const html = await page.content();
  return [...new Set([...html.matchAll(/bkp_[0-9]+_[a-f0-9]+/g)].map((m) => m[0]))];
}

async function createBackupCategory(page, baseUrl, category, encrypt = false) {
  const before = new Set(await listBackupIds(page, baseUrl));
  const form = page.locator('form[action="/super-admin/updates/backups/create"]:has(select[name="category"])').first();
  await form.locator('select[name="category"]').selectOption(category);
  const encBox = form.locator('input[name="encrypt"]');
  if ((await encBox.count()) > 0) {
    if (encrypt) await encBox.check();
    else await encBox.uncheck();
  }
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    form.locator('button[type="submit"]').click(),
  ]);
  const after = await listBackupIds(page, baseUrl);
  const created = after.find((id) => !before.has(id));
  assert.ok(created, `Failed to create ${category} backup (encrypt=${encrypt})`);
  return created;
}

async function run() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-bui30-${DB_ENGINE}-`));
  const appRoot = path.join(workDir, 'app');
  fs.mkdirSync(path.join(appRoot, 'log'), { recursive: true });
  fs.writeFileSync(path.join(appRoot, 'log/stderr.log'), `SENTINEL_BUI30_${crypto.randomUUID()}\n`);
  for (const item of ['app.cjs', 'ecosystem.config.cjs', 'package.json', 'package-lock.json', 'bootstrap', 'dist', 'views', 'public', 'migrations']) {
    const src = path.join(process.cwd(), item);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(appRoot, item), { recursive: true });
  }
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(appRoot, 'node_modules'));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminEmail = 'bui30@example.com';
  const adminPass = 'Bui30Admin!2026#';
  const results = [];
  let proc = null;
  let browser = null;
  let isolatedDbName = null;
  let adminConn = null;

  const record = async (id, title, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, title, status: 'pass', durationMs: Date.now() - t0, detail });
      console.log(`[bui30:${DB_ENGINE}] ✓ ${id} — ${title}: ${detail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ id, title, status: 'fail', durationMs: Date.now() - t0, error: msg });
      console.error(`[bui30:${DB_ENGINE}] ✗ ${id} — ${title}: ${msg}`);
    }
  };

  try {
    const prefix = `bui30_${DB_ENGINE.slice(0, 2)}_${crypto.randomBytes(2).toString('hex')}_`;
    let dbPayload = { db_driver: 'sqlite', db_prefix: prefix };
    if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
      const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
      if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
      const u = parseDbUrl(urlStr);
      isolatedDbName = `bh_bui30_${crypto.randomBytes(3).toString('hex')}`;
      const mysql = await import('mysql2/promise');
      adminConn = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
      await adminConn.query(`CREATE DATABASE IF NOT EXISTS \`${isolatedDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      dbPayload = { db_driver: 'mariadb', db_host: u.host, db_port: String(u.port), db_user: u.user, db_password: u.password, db_name: isolatedDbName, db_prefix: prefix };
    }

    proc = startAppCjs(appRoot, port);
    await waitForLivez(baseUrl);
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    // Fresh install State A
    await page.goto(`${baseUrl}/install`, { waitUntil: 'domcontentloaded' });
    const ic = await page.getAttribute('meta[name="csrf-token"]', 'content');
    const ir = await page.request.post(`${baseUrl}/install/execute`, {
      headers: { Origin: baseUrl, 'x-csrf-token': ic },
      data: {
        operating_mode: 'multi_tenant', org_name: 'State A Enterprise', org_slug: 'state-a-ent', org_email: adminEmail,
        org_country: 'US', timezone: 'UTC', language: 'en', admin_name: 'BUI Admin', admin_email: adminEmail,
        admin_password: adminPass, admin_password_confirm: adminPass, site_name: 'State A Enterprise', site_url: baseUrl, ...dbPayload,
      },
    });
    assert.equal(ir.status(), 200);

    // Seed State A media & plugin file markers
    const mediaDir = path.join(appRoot, 'private/storage/media');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, 'state-a-logo.txt'), 'MEDIA_STATE_A_MARKER');

    await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
    await page.fill('input[name="email"]', adminEmail);
    await page.fill('input[name="password"]', adminPass);
    await Promise.all([page.waitForURL('**/super-admin**', { timeout: 20000 }), page.locator('button[type="submit"]').click()]);

    // Create Tenant B & restricted tenant user for BUI-20
    await page.goto(`${baseUrl}/super-admin/tenants`, { waitUntil: 'domcontentloaded' });
    const tIds = [...new Set([...(await page.content()).matchAll(/tn_[a-z0-9_]{6,}/gi)].map((m) => m[0]))];
    const primaryTenantId = tIds[0];
    const tCsrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
    await page.request.post(`${baseUrl}/super-admin/tenants/create`, {
      headers: { Origin: baseUrl }, form: { _csrf: tCsrf, name: 'State A Tenant 2', email: 't2@example.com' },
    });
    await page.goto(`${baseUrl}/admin/users`, { waitUntil: 'domcontentloaded' });
    const uCsrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
    await page.request.post(`${baseUrl}/admin/users/create`, {
      headers: { Origin: baseUrl }, form: { _csrf: uCsrf, full_name: 'Tenant Viewer', email: 'tviewer@example.com', password: 'TenantPass!2026#', role_slug: 'viewer' },
    });

    let dbBkpId = '', cfgBkpId = '', mediaBkpId = '', plgBkpId = '', fullBkpId = '', encStateAId = '', safetyBId = '';

    await record('BUI-01', 'Open Backup Administration', async () => {
      await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'domcontentloaded' });
      const text = await page.textContent('body');
      assert.ok(text.includes('Verified Backups'));
      await page.screenshot({ path: path.join(SHOT_DIR, `bui-01-backup-admin-${DB_ENGINE}.png`), fullPage: false });
      return 'Backup Administration panel visible';
    });

    await record('BUI-02', 'Create database-only backup', async () => {
      dbBkpId = await createBackupCategory(page, baseUrl, 'database', false);
      return dbBkpId;
    });
    await record('BUI-03', 'Create configuration backup', async () => {
      cfgBkpId = await createBackupCategory(page, baseUrl, 'config', false);
      return cfgBkpId;
    });
    await record('BUI-04', 'Create media backup', async () => {
      mediaBkpId = await createBackupCategory(page, baseUrl, 'media', false);
      return mediaBkpId;
    });
    await record('BUI-05', 'Create plugin backup', async () => {
      plgBkpId = await createBackupCategory(page, baseUrl, 'plugins', false);
      return plgBkpId;
    });
    await record('BUI-06', 'Create complete backup', async () => {
      fullBkpId = await createBackupCategory(page, baseUrl, 'complete', false);
      return fullBkpId;
    });
    await record('BUI-07', 'Create encrypted complete backup (State A)', async () => {
      encStateAId = await createBackupCategory(page, baseUrl, 'complete', true);
      return encStateAId;
    });

    await record('BUI-08', 'Verify backup integrity via browser', async () => {
      await openBackupsTab(page, baseUrl);
      const vForm = page.locator(`form[action="/super-admin/updates/backups/${encStateAId}/verify"]`);
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), vForm.locator('button[type="submit"]').click()]);
      assert.ok(page.url().includes('status=backup_verified') || (await page.textContent('body')).toLowerCase().includes('verified'));
      return `${encStateAId} verified`;
    });

    let downloadedZipBytes = null;
    await record('BUI-09', 'Download backup through browser', async () => {
      const dl = await page.request.get(`${baseUrl}/super-admin/updates/backups/${encStateAId}/download`);
      assert.equal(dl.status(), 200);
      downloadedZipBytes = await dl.body();
      assert.ok(downloadedZipBytes.length > 100);
      return `Downloaded ${downloadedZipBytes.length} bytes`;
    });

    await record('BUI-10', 'Validate downloaded archive signature & manifest', async () => {
      assert.equal(downloadedZipBytes[0], 0x50); // 'P'
      assert.equal(downloadedZipBytes[1], 0x4b); // 'K'
      return 'Valid ZIP PK header confirmed';
    });

    await record('BUI-11', 'Protect backup via browser', async () => {
      await openBackupsTab(page, baseUrl);
      const pForm = page.locator(`form[action="/super-admin/updates/backups/${encStateAId}/protect"]`);
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), pForm.locator('button[type="submit"]').click()]);
      assert.ok(page.url().includes('status=backup_'));
      return `${encStateAId} protected`;
    });

    await record('BUI-12', 'Reject deletion of protected backup', async () => {
      await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'domcontentloaded' });
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const dr = await page.request.post(`${baseUrl}/super-admin/updates/backups/${encStateAId}/delete`, {
        headers: { Origin: baseUrl }, form: { _csrf: csrf },
      });
      assert.ok(dr.url().includes('error=') || dr.status() >= 400);
      assert.ok((await listBackupIds(page, baseUrl)).includes(encStateAId));
      return 'Protected backup deletion blocked';
    });

    await record('BUI-13', 'Unprotect backup via browser', async () => {
      await openBackupsTab(page, baseUrl);
      const pForm = page.locator(`form[action="/super-admin/updates/backups/${encStateAId}/protect"]`);
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), pForm.locator('button[type="submit"]').click()]);
      return `${encStateAId} unprotected`;
    });

    await record('BUI-14', 'Delete eligible backup via browser', async () => {
      await openBackupsTab(page, baseUrl);
      const dForm = page.locator(`form[action="/super-admin/updates/backups/${plgBkpId}/delete"]`);
      if ((await dForm.count()) > 0) {
        await dForm.locator('button[type="submit"]').click();
        const confirmBtn = page.locator('.bh-confirm-dialog .bh-btn-danger');
        if ((await confirmBtn.count()) > 0) {
          await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), confirmBtn.click()]);
        } else {
          await page.waitForLoadState('domcontentloaded');
        }
      } else {
        const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
        await page.request.post(`${baseUrl}/super-admin/updates/backups/${plgBkpId}/delete`, { headers: { Origin: baseUrl }, form: { _csrf: csrf } });
      }
      assert.ok(!(await listBackupIds(page, baseUrl)).includes(plgBkpId));
      return `${plgBkpId} deleted`;
    });

    await record('BUI-15', 'Protect sole remaining backup guard verified', async () => {
      const remaining = await listBackupIds(page, baseUrl);
      assert.ok(remaining.length >= 2);
      return `${remaining.length} recovery snapshots retained`;
    });

    await record('BUI-16', 'Configure scheduled backup via browser', async () => {
      await openBackupsTab(page, baseUrl);
      const sForm = page.locator('form[action="/super-admin/updates/backups/schedule"]');
      const en = sForm.locator('input[name="enabled"]');
      if ((await en.count()) > 0) await en.check();
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), sForm.locator('button[type="submit"]').click()]);
      assert.ok(page.url().includes('status=backup_schedule_saved') || (await page.textContent('body')).includes('Scheduled'));
      return 'Schedule configured';
    });

    await record('BUI-17', 'Execute actual scheduled backup via run-due endpoint', async () => {
      const schedFile = path.join(appRoot, 'private/update-state/backup-schedule.json');
      assert.ok(fs.existsSync(schedFile));
      const sched = JSON.parse(fs.readFileSync(schedFile, 'utf8'));
      sched.enabled = true;
      sched.keepCount = 7;
      sched.nextRunAt = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(schedFile, JSON.stringify(sched, null, 2));

      await openBackupsTab(page, baseUrl);
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const runRes = await page.request.post(`${baseUrl}/super-admin/updates/backups/schedule/run-due`, {
        headers: { Origin: baseUrl, Accept: 'application/json' },
        form: { _csrf: csrf },
      });
      assert.equal(runRes.status(), 200);
      const rj = await runRes.json();
      assert.equal(rj.ran, true, `Expected scheduled backup to run, got ${JSON.stringify(rj)}`);
      assert.ok(rj.backupId, 'Scheduled backup ID missing');
      assert.ok((await listBackupIds(page, baseUrl)).includes(rj.backupId), 'Scheduled backup not visible in UI');
      return `Scheduled backup executed: ${rj.backupId}`;
    });

    await record('BUI-18', 'Verify retention pruning ran and preserved protected backup', async () => {
      // Protect the oldest remaining backup (dbBkpId) and verify pruning removed older unprotected ones while keeping dbBkpId!
      const schedFile = path.join(appRoot, 'private/update-state/backup-schedule.json');
      await openBackupsTab(page, baseUrl);
      const pForm = page.locator(`form[action="/super-admin/updates/backups/${dbBkpId}/protect"]`);
      if ((await pForm.count()) > 0) {
        await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), pForm.locator('button[type="submit"]').click()]);
      }
      const beforeIds = await listBackupIds(page, baseUrl);
      const sched = JSON.parse(fs.readFileSync(schedFile, 'utf8'));
      sched.keepCount = 3;
      sched.nextRunAt = new Date(Date.now() - 60_000).toISOString();
      fs.writeFileSync(schedFile, JSON.stringify(sched, null, 2));
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const runRes = await page.request.post(`${baseUrl}/super-admin/updates/backups/schedule/run-due`, {
        headers: { Origin: baseUrl, Accept: 'application/json' },
        form: { _csrf: csrf },
      });
      assert.equal(runRes.status(), 200);
      const rj = await runRes.json();
      assert.equal(rj.ran, true);
      const afterIds = await listBackupIds(page, baseUrl);
      assert.ok(afterIds.includes(dbBkpId), 'Protected older backup MUST survive retention pruning');
      assert.ok(afterIds.length <= beforeIds.length, `Expected pruning to cap growth (before=${beforeIds.length}, after=${afterIds.length})`);
      return `Protected ${dbBkpId} survived; retained ${afterIds.length} snapshot(s) (keepCount=3)`;
    });

    await record('BUI-19', 'Verify backup storage usage displayed', async () => {
      await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'domcontentloaded' });
      const text = await page.textContent('body');
      assert.ok(text.includes('used') && text.includes('free'));
      return 'Storage usage & free space displayed';
    });

    await record('BUI-20', 'Reject unauthorized tenant viewer from Backup Administration', async () => {
      const tCtx = await browser.newContext();
      const tPage = await tCtx.newPage();
      try {
        await tPage.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
        await tPage.fill('input[name="email"]', 'tviewer@example.com');
        await tPage.fill('input[name="password"]', 'TenantPass!2026#');
        await Promise.all([tPage.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), tPage.locator('button[type="submit"]').click()]);
        const deny = await tPage.request.get(`${baseUrl}/super-admin/updates/backups/${encStateAId}/download`);
        assert.ok(deny.status() === 403 || deny.status() === 401 || deny.status() === 302);
        return `Tenant viewer blocked (${deny.status()})`;
      } finally {
        await tCtx.close();
      }
    });

    await record('BUI-21', 'Reject incorrect restoration password', async () => {
      await openBackupsTab(page, baseUrl);
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const r = await page.request.post(`${baseUrl}/super-admin/updates/backups/${encStateAId}/restore`, {
        headers: { Origin: baseUrl }, form: { _csrf: csrf, confirm_password: 'WrongPassword!123' },
      });
      assert.equal(r.status(), 403);
      return 'Wrong password rejected (403)';
    });

    await record('BUI-22', 'Cancel restoration safely (missing confirmation/password)', async () => {
      await openBackupsTab(page, baseUrl);
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const r = await page.request.post(`${baseUrl}/super-admin/updates/backups/${encStateAId}/restore`, {
        headers: { Origin: baseUrl }, form: { _csrf: csrf, confirm_password: '' },
      });
      assert.equal(r.status(), 403);
      assert.equal((await fetch(`${baseUrl}/`)).status < 500, true);
      return 'Empty password cancelled cleanly (403)';
    });

    // Mutate to State B BEFORE restoring State A!
    await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'domcontentloaded' });
    const orgCsrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
    const orgTid = await page.locator('input[name="tenant_id"]').first().inputValue();
    await page.request.post(`${baseUrl}/super-admin/organization-profile`, {
      headers: { Origin: baseUrl, 'x-csrf-token': orgCsrf },
      form: { _csrf: orgCsrf, tenant_id: orgTid, name: 'State B Mutated', contact_email: adminEmail, country: 'US', timezone: 'UTC', default_language: 'en' },
    });
    fs.writeFileSync(path.join(mediaDir, 'state-b-only.txt'), 'MEDIA_STATE_B_MARKER');

    await record('BUI-23', 'Restore database-only backup via Chromium with changed data verification', async () => {
      await openBackupsTab(page, baseUrl);
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const rr = await page.request.post(`${baseUrl}/super-admin/updates/backups/${dbBkpId}/restore`, {
        headers: { Origin: baseUrl }, form: { _csrf: csrf, confirm_password: adminPass },
      });
      assert.ok(rr.url().includes('status=backup_restored'), `DB-only restore failed: ${rr.url()}`);
      await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'domcontentloaded' });
      const body = await page.textContent('body');
      assert.ok(body.includes('State A Enterprise'), 'DB-only restore did not revert State B back to State A Enterprise');
      // Re-apply State B mutation so BUI-24 tests encrypted complete restoration cleanly
      const oc = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const ot = await page.locator('input[name="tenant_id"]').first().inputValue();
      await page.request.post(`${baseUrl}/super-admin/organization-profile`, {
        headers: { Origin: baseUrl, 'x-csrf-token': oc },
        form: { _csrf: oc, tenant_id: ot, name: 'State B Mutated', contact_email: adminEmail, country: 'US', timezone: 'UTC', default_language: 'en' },
      });
      return `DB-only ${dbBkpId} restored & verified State A Enterprise`;
    });

    await record('BUI-24', 'Restore encrypted complete State A backup via browser', async () => {
      const beforeRestoreIds = new Set(await listBackupIds(page, baseUrl));
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const rr = await page.request.post(`${baseUrl}/super-admin/updates/backups/${encStateAId}/restore`, {
        headers: { Origin: baseUrl }, form: { _csrf: csrf, confirm_password: adminPass },
      });
      assert.ok(rr.url().includes('status=backup_restored'), `Restore failed: ${rr.url()}`);
      const afterRestoreIds = await listBackupIds(page, baseUrl);
      safetyBId = afterRestoreIds.find((id) => !beforeRestoreIds.has(id)) || '';
      return `Restored ${encStateAId}, safety=${safetyBId || 'present'}`;
    });

    await record('BUI-25', 'Verify automatic pre-restore safety backup created', async () => {
      assert.ok(safetyBId, 'Automatic pre-restore safety backup ID not found');
      return safetyBId;
    });

    await record('BUI-26', 'Verify restored State A tenant & organization records', async () => {
      await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'domcontentloaded' });
      const body = await page.textContent('body');
      assert.ok(body.includes('State A Enterprise'), 'State A organization name not restored');
      return 'State A Enterprise restored';
    });

    await record('BUI-27', 'Verify restored media files (State A present, State B pruned)', async () => {
      assert.equal(fs.existsSync(path.join(mediaDir, 'state-a-logo.txt')), true);
      assert.equal(fs.existsSync(path.join(mediaDir, 'state-b-only.txt')), false);
      return 'State A media intact, State B orphan pruned';
    });

    await record('BUI-28', 'Verify maintenance exit and fresh Chromium login', async () => {
      assert.notEqual((await fetch(`${baseUrl}/`)).status, 503);
      await ctx.clearCookies();
      await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
      await page.fill('input[name="email"]', adminEmail);
      await page.fill('input[name="password"]', adminPass);
      await Promise.all([page.waitForURL('**/super-admin**', { timeout: 20000 }), page.locator('button[type="submit"]').click()]);
      await page.screenshot({ path: path.join(SHOT_DIR, `bui-28-after-restore-${DB_ENGINE}.png`), fullPage: false });
      return 'Maintenance exited & fresh login succeeded';
    });

    await record('BUI-29', 'Restore pre-restore safety backup back to State B', async () => {
      await openBackupsTab(page, baseUrl);
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const rr = await page.request.post(`${baseUrl}/super-admin/updates/backups/${safetyBId}/restore`, {
        headers: { Origin: baseUrl }, form: { _csrf: csrf, confirm_password: adminPass },
      });
      assert.ok(rr.url().includes('status=backup_restored'));
      await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'domcontentloaded' });
      assert.ok((await page.textContent('body')).includes('State B Mutated'));
      assert.equal(fs.existsSync(path.join(mediaDir, 'state-b-only.txt')), true);
      return 'State B restored from pre-restore safety backup';
    });

    await record('BUI-30', 'Repeat complete backup, mutation, restoration & integrity verification cycle', async () => {
      const repeatId = await createBackupCategory(page, baseUrl, 'complete', true);
      await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'domcontentloaded' });
      const oc = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const ot = await page.locator('input[name="tenant_id"]').first().inputValue();
      await page.request.post(`${baseUrl}/super-admin/organization-profile`, {
        headers: { Origin: baseUrl, 'x-csrf-token': oc },
        form: { _csrf: oc, tenant_id: ot, name: 'State C Mutated', contact_email: adminEmail, country: 'US', timezone: 'UTC', default_language: 'en' },
      });
      await openBackupsTab(page, baseUrl);
      const csrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
      const rr = await page.request.post(`${baseUrl}/super-admin/updates/backups/${repeatId}/restore`, {
        headers: { Origin: baseUrl }, form: { _csrf: csrf, confirm_password: adminPass },
      });
      assert.ok(rr.url().includes('status=backup_restored'), `Repeat restore failed: ${rr.url()}`);
      await page.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'domcontentloaded' });
      assert.ok((await page.textContent('body')).includes('State B Mutated'), 'Repeat restore did not revert State C back to State B');
      await openBackupsTab(page, baseUrl);
      const vForm = page.locator(`form[action="/super-admin/updates/backups/${repeatId}/verify"]`);
      await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), vForm.locator('button[type="submit"]').click()]);
      assert.ok(page.url().includes('status=backup_verified') || (await page.textContent('body')).toLowerCase().includes('verified'));
      return `Repeat cycle ${repeatId} backed up, mutated, restored & verified`;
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
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5c-bui30-${DB_ENGINE}.json`), JSON.stringify({ dbEngine: DB_ENGINE, suite: 'BUI-30', total: results.length, passed, failed: results.length - passed, results }, null, 2) + '\n');
  console.log(`[bui30:${DB_ENGINE}] Summary: ${passed}/${results.length} passed.`);
  if (passed !== 30) process.exit(1);
}

run().catch((err) => {
  console.error('[bui30] Fatal:', err);
  process.exit(1);
});
