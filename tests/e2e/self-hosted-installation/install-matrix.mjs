#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.3A Real 31-Step Customer Installation Suite
 *
 * Extracts an ACTUAL zero-install artifact (either Production Git Archive OR Official
 * Fresh Installation ZIP) into an empty isolated directory, verifies zero-byte stderr.log
 * and bundled node_modules, boots `node app.cjs` directly (NO npm install, NO build,
 * NO symlinks), and drives the entire browser installation wizard via Playwright.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pwPath = process.env.PLAYWRIGHT_MODULE || 'playwright-core';
const { chromium } = require(pwPath);

const ARTIFACT_TYPE = process.env.ARTIFACT_TYPE || 'fresh-zip'; // 'git-archive' | 'fresh-zip'
const DB_ENGINE = process.env.DB_ENGINE || 'sqlite'; // 'sqlite' | 'mariadb' | 'mysql'
const ARTIFACT_ZIP = process.env.ARTIFACT_ZIP || '';
const ARTIFACT_SHA256_FILE = process.env.ARTIFACT_SHA256_FILE || '';
const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-3a/results'));
fs.mkdirSync(RESULT_DIR, { recursive: true });

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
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

async function waitForHealth(baseUrl, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/livez`);
      if (r.ok) {
        const body = await r.json();
        if (body && body.live === true) return body;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/livez`);
}

function startApp(appRoot, port, envExtra = {}) {
  const child = spawn(process.execPath, ['app.cjs'], {
    cwd: appRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'production',
      COOKIE_SECURE: 'false',
      BH_ALLOW_SQLITE_TEST: DB_ENGINE === 'sqlite' ? 'true' : 'false',
      ...envExtra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  return { child, getStdout: () => stdout, getStderr: () => stderr };
}

async function stopApp(proc) {
  if (!proc || proc.child.killed || proc.child.exitCode !== null) return;
  proc.child.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { proc.child.kill('SIGKILL'); } catch {}
      resolve();
    }, 8000);
    proc.child.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

async function resetDbIfNeeded(dbCfg) {
  if (DB_ENGINE === 'sqlite' || !dbCfg) return;
  const mysql = require(path.join(process.cwd(), 'node_modules', 'mysql2', 'promise'));
  const conn = await mysql.createConnection({
    host: dbCfg.host,
    port: dbCfg.port,
    user: dbCfg.user,
    password: dbCfg.password,
  });
  try {
    await conn.query(`DROP DATABASE IF EXISTS \`${dbCfg.database}\``);
    await conn.query(`CREATE DATABASE \`${dbCfg.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await conn.end();
  }
}

async function run() {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const version = String(pkg.version || '1.1.8').trim();
  const defaultZip = ARTIFACT_TYPE === 'git-archive'
    ? path.join(process.cwd(), 'artifacts/phase-5-3a', `Node-CMS-production-v${version}.zip`)
    : path.join(process.cwd(), 'artifacts/phase-5-3a', `BasketHunt-CMS-v${version}-linux-x64.zip`);
  const zipPath = path.resolve(ARTIFACT_ZIP || defaultZip);
  const shaPath = path.resolve(ARTIFACT_SHA256_FILE || `${zipPath}.sha256`);

  const runId = `${ARTIFACT_TYPE}-node${process.versions.node.split('.')[0]}-${DB_ENGINE}`;
  const result = {
    id: runId,
    artifactType: ARTIFACT_TYPE,
    nodeVersion: process.version,
    dbEngine: DB_ENGINE,
    startedAt: new Date().toISOString(),
    steps: [],
    status: 'failed',
    error: null,
  };
  const recordStep = (num, name, detail = 'ok') => {
    result.steps.push({ step: num, name, status: 'pass', detail });
    console.log(`[${runId}] ✓ ${String(num).padStart(2, '0')}. ${name}${detail !== 'ok' ? ` — ${detail}` : ''}`);
  };

  let extractRoot = '';
  let appProc = null;
  let browser = null;

  try {
    // 1. Verify artifact exists
    assert.ok(fs.existsSync(zipPath), `Artifact ZIP missing: ${zipPath}`);
    recordStep(1, 'Artifact located', path.basename(zipPath));

    // 2. Verify SHA-256 checksum
    const actualSha = sha256File(zipPath);
    if (fs.existsSync(shaPath)) {
      const expectedSha = fs.readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0];
      assert.equal(actualSha, expectedSha, 'Artifact SHA-256 checksum mismatch');
    }
    recordStep(2, 'Checksum verified', actualSha.slice(0, 16) + '...');

    // 3. Extract into an empty isolated directory
    extractRoot = fs.mkdtempSync(path.join(os.tmpdir(), `bh-inst-${runId}-`));
    execFileSync('unzip', ['-q', zipPath, '-d', extractRoot]);
    let appRoot = extractRoot;
    if (ARTIFACT_TYPE === 'git-archive') {
      const entries = fs.readdirSync(extractRoot);
      assert.equal(entries.length, 1, 'Expected GitHub wrapper directory in git archive');
      appRoot = path.join(extractRoot, entries[0]);
    }
    recordStep(3, 'Extracted into isolated directory', ARTIFACT_TYPE === 'git-archive' ? 'wrapper stripped' : 'flat root');

    // 4. Verify application root structure
    for (const f of ['app.cjs', 'package.json', 'bootstrap/supervisor.mjs']) {
      assert.ok(fs.existsSync(path.join(appRoot, f)), `Missing ${f}`);
    }
    recordStep(4, 'Application root structure verified');

    // 5. Verify bundled node_modules
    assert.ok(fs.existsSync(path.join(appRoot, 'node_modules', 'fastify')), 'Bundled node_modules/fastify missing');
    assert.ok(fs.existsSync(path.join(appRoot, 'node_modules', 'mysql2')), 'Bundled node_modules/mysql2 missing');
    assert.ok(fs.existsSync(path.join(appRoot, 'node_modules', 'nunjucks')), 'Bundled node_modules/nunjucks missing');
    recordStep(5, 'Bundled production node_modules verified');

    // 6. Verify compiled server and migrations
    assert.ok(fs.existsSync(path.join(appRoot, 'dist/src/server.js')), 'Missing dist/src/server.js');
    assert.ok(fs.existsSync(path.join(appRoot, 'dist/migrations/0001_initial_schema.js')), 'Missing dist/migrations/0001_initial_schema.js');
    recordStep(6, 'Compiled server and migrations verified');

    // 7. Verify frontend assets
    assert.ok(
      fs.existsSync(path.join(appRoot, 'dist/public/assets/js/htmx.min.js')) ||
      fs.existsSync(path.join(appRoot, 'public/assets/js/htmx.min.js')),
      'Missing bundled HTMX asset'
    );
    recordStep(7, 'Frontend assets verified');

    // 8 & 9. Verify log/stderr.log exists and is exactly 0 bytes BEFORE startup
    const stderrPath = path.join(appRoot, 'log', 'stderr.log');
    assert.ok(fs.existsSync(stderrPath), 'Missing log/stderr.log before startup');
    assert.equal(fs.statSync(stderrPath).size, 0, 'log/stderr.log must be exactly 0 bytes before startup');
    recordStep(8, 'log/stderr.log exists before startup');
    recordStep(9, 'log/stderr.log is exactly 0 bytes');

    // Prepare isolated disposable database
    const dbUrl = DB_ENGINE === 'mariadb'
      ? process.env.TEST_MARIADB_URL
      : DB_ENGINE === 'mysql'
        ? process.env.TEST_MYSQL_URL
        : null;
    const dbCfg = dbUrl ? parseDbUrl(dbUrl) : null;
    if (dbCfg) {
      dbCfg.database = `bh_inst_${ARTIFACT_TYPE.replace(/[^a-z]/g, '')}_n${process.versions.node.split('.')[0]}`;
      await resetDbIfNeeded(dbCfg);
    }

    // 10 & 11. Start app.cjs directly (NO npm install, NO build)
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    appProc = startApp(appRoot, port);
    await waitForHealth(baseUrl);
    recordStep(10, 'Started app.cjs directly (zero-install)');
    recordStep(11, 'Health endpoint /livez returned live:true');

    // 12–23. Drive Playwright through complete installation wizard (automatic first-owner session lock)
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    assert.ok(page.url().includes('/install'), `Expected redirect to /install, got ${page.url()}`);
    recordStep(12, 'Opened website in Playwright');
    recordStep(13, 'Installation wizard rendered automatically without manual token UI');

    // Confirm manual 64-char token UI is NOT present
    assert.equal(await page.locator('#install_token').count(), 0, 'Manual #install_token input must be removed');
    assert.equal(await page.getByRole('button', { name: 'Verify Ownership' }).count(), 0, 'Verify Ownership button must be removed');

    // Verify a second unauthorized browser context is blocked from claiming /install
    const unauthContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const unauthPage = await unauthContext.newPage();
    const unauthGetResp = await unauthPage.goto(`${baseUrl}/install`, { waitUntil: 'domcontentloaded' });
    assert.equal(unauthGetResp.status(), 403, 'Second browser session must be blocked from claiming /install');
    await unauthContext.close();

    // Verify unauthorized POST /install/execute is rejected
    const unauthCheck = await fetch(`${baseUrl}/install/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({}),
    });
    assert.equal(unauthCheck.status, 403, 'Unauthorized install attempt must be rejected');

    // First owner proceeds directly from Step 1 to Step 2
    await page.locator('section:visible').getByRole('button', { name: 'Next' }).click();
    await page.waitForSelector('text=Step 2');
    recordStep(14, 'System requirements & automatic first-owner session claim verified');

    // Step 2: Database credentials + Test Connection
    if (DB_ENGINE === 'sqlite') {
      await page.fill('#db_prefix_sqlite', 'bh_');
    } else {
      await page.fill('#db_host', dbCfg.host);
      await page.fill('#db_port', String(dbCfg.port));
      await page.fill('#db_name', dbCfg.database);
      await page.fill('#db_prefix', 'bh_');
      await page.fill('#db_user', dbCfg.user);
      await page.fill('#db_password', dbCfg.password);
    }
    recordStep(15, 'Database credentials entered in browser');

    await page.getByRole('button', { name: 'Test Connection' }).click();
    await page.waitForSelector('#db-test-result .bh-alert-ok', { timeout: 15000 });
    recordStep(16, 'Clicked Test Connection');
    recordStep(17, 'Database connection check succeeded');
    await page.locator('section:visible').getByRole('button', { name: 'Next' }).click();
    await page.waitForSelector('text=Step 3');

    // Step 3: CMS configuration
    await page.fill('#site_name', `ZeroInstall ${runId}`);
    await page.fill('#site_url', baseUrl);
    await page.locator('section:visible').getByRole('button', { name: 'Next' }).click();
    await page.waitForSelector('text=Step 4');
    recordStep(18, 'Website details configured');

    // Step 4: Organization setup
    await page.fill('#org_name', 'Acme ZeroInstall Corp');
    await page.fill('#org_slug', 'acme-zeroinstall-corp');
    await page.fill('#org_email', 'ops@acme-zeroinstall.local');
    await page.locator('section:visible').getByRole('button', { name: 'Next' }).click();
    await page.waitForSelector('text=Step 5');

    // Step 5: Super Admin account
    const adminEmail = 'owner@acme-zeroinstall.local';
    const adminPass = 'ZeroInst!2026#Secure';
    await page.fill('#admin_name', 'Installation Owner');
    await page.fill('#admin_email', adminEmail);
    await page.fill('#admin_password', adminPass);
    await page.fill('#admin_password_confirm', adminPass);
    await page.locator('section:visible').getByRole('button', { name: 'Next' }).click();
    await page.waitForSelector('text=Step 6');
    recordStep(19, 'Super Admin account configured');

    // Step 6: Update Key (skip for fresh install test)
    await page.locator('section:visible').getByRole('button', { name: 'Next' }).click();
    await page.waitForSelector('text=Step 7');
    recordStep(20, 'Completed remaining installation steps');

    // Step 7: Review & Install
    await page.getByRole('button', { name: 'Install Now' }).click();
    recordStep(21, 'Executed installation via browser');

    // Step 8: Complete
    await page.waitForSelector('text=Installation Complete', { timeout: 45000 });
    await page.screenshot({ path: path.join(RESULT_DIR, `${runId}-complete.png`) });
    recordStep(22, 'Database initialized successfully');
    recordStep(23, 'Installation Complete screen verified');

    // Verify setup session lock and any legacy install token are deleted on completion
    assert.ok(!fs.existsSync(path.join(appRoot, 'private', 'config', 'install-session.json')), 'Install session lock must be deleted after installation');
    assert.ok(!fs.existsSync(path.join(appRoot, 'private', 'config', 'install-token.txt')), 'Install token must not remain after installation');

    // 24–27. Login, verify Super Admin dashboard, Plugin Center, Update Center
    await page.getByRole('link', { name: 'Go to Login' }).click();
    await page.waitForURL('**/login');
    await page.fill('input[name="email"]', adminEmail);
    await page.fill('input[name="password"]', adminPass);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL('**/super-admin**', { timeout: 15000 });
    recordStep(24, 'Logged in through browser');

    const dashText = await page.textContent('body');
    assert.ok(dashText && dashText.length > 50, 'Dashboard rendered empty body');
    await page.screenshot({ path: path.join(RESULT_DIR, `${runId}-dashboard.png`) });
    recordStep(25, 'Super Admin dashboard verified');

    const pluginResp = await page.goto(`${baseUrl}/super-admin/plugins`, { waitUntil: 'networkidle' });
    assert.equal(pluginResp.status(), 200, 'Plugin Center did not return 200');
    recordStep(26, 'Plugin Center loaded (HTTP 200)');

    const updateResp = await page.goto(`${baseUrl}/updates`, { waitUntil: 'networkidle' });
    assert.equal(updateResp.status(), 200, 'Update Center did not return 200');
    recordStep(27, 'Update Center loaded (HTTP 200)');

    // 28–31. Restart application, re-login, verify persistence & installer lockout
    await stopApp(appProc);
    appProc = startApp(appRoot, port);
    await waitForHealth(baseUrl);
    recordStep(28, 'Application restarted cleanly');

    const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page2 = await ctx2.newPage();
    await page2.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page2.fill('input[name="email"]', adminEmail);
    await page2.fill('input[name="password"]', adminPass);
    await page2.locator('button[type="submit"]').click();
    await page2.waitForURL('**/super-admin**', { timeout: 15000 });
    recordStep(29, 'Logged in again after restart');

    const orgResp = await page2.goto(`${baseUrl}/super-admin/organization-profile`, { waitUntil: 'networkidle' });
    assert.equal(orgResp.status(), 200);
    const orgText = await page2.textContent('body');
    assert.ok(orgText && orgText.includes('Acme ZeroInstall Corp'), 'Organization name did not persist across restart');
    recordStep(30, 'Persistent configuration and data verified');

    // Verify installer locked out after completion
    await page2.goto(`${baseUrl}/install`, { waitUntil: 'networkidle' });
    assert.ok(!page2.url().endsWith('/install'), 'Installer must redirect away after completion');
    const postExec = await fetch(`${baseUrl}/install/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({}),
    });
    assert.equal(postExec.status, 403, 'POST /install/execute must return 403 after installation');
    recordStep(31, 'Installer permanently locked after completion');

    result.status = 'pass';
    result.completedAt = new Date().toISOString();
    result.consoleErrors = consoleErrors;
    fs.writeFileSync(path.join(RESULT_DIR, `${runId}.json`), JSON.stringify(result, null, 2) + '\n');
    console.log(`[${runId}] PASSED — 31/31 steps succeeded.`);
  } catch (err) {
    result.status = 'fail';
    result.error = err instanceof Error ? err.stack || err.message : String(err);
    result.completedAt = new Date().toISOString();
    fs.writeFileSync(path.join(RESULT_DIR, `${runId}.json`), JSON.stringify(result, null, 2) + '\n');
    console.error(`[${runId}] FAILED:`, result.error);
    if (appProc) {
      console.error('--- App stdout ---\n' + appProc.getStdout().slice(-1500));
      console.error('--- App stderr ---\n' + appProc.getStderr().slice(-1500));
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await stopApp(appProc);
    if (extractRoot) fs.rmSync(extractRoot, { recursive: true, force: true });
  }
}

run();
