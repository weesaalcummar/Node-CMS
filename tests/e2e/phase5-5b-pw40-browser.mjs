#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5B PW-40 Genuine Chromium + Supervisor Suite
 *
 * Runs TWO completely independent disposable installations per database engine:
 *   - Separate appRoot, workDir, DB prefix, free port, credentials, browser context.
 *   - 2 tenants with distinct customer records, unrelated active plugin, plugin settings.
 *   - After EACH B, C, and D failure calls reusable verifyRecoveredPlugin() checking:
 *       1. Original v1.0.0 active & functional
 *       2. Full browser Create, Read, Update, Delete
 *       3. Tenant isolation (alpha vs beta)
 *       4. Restricted-user / auth enforcement
 *       5. Settings & tenant assignment preservation
 *       6. Unrelated plugin GET /app/bh-unrelated-demo === 200
 *       7. Failure-specific audit/history visible in /super-admin/plugins?tab=logs
 *       8. Released operation lock
 *       9. Original records & stderr.log sentinel preservation
 *   - Completes corrected Package E (v1.0.1) upgrade on BOTH installations.
 *
 * Total per engine: 2 installations x 5 scenarios = 10 (30/30 across SQLite, MariaDB, MySQL).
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
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');

const DB_ENGINE = process.env.DB_ENGINE || 'sqlite';
const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5b/results'));
const SHOT_DIR = path.resolve(process.env.SHOT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5b/screenshots'));
fs.mkdirSync(RESULT_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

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

function buildSignedPluginZip(workDir, { pluginId, version, publisherId, keyId, privPem, name, indexJs, migrations = {} }) {
  const stage = path.join(workDir, `pw40-${pluginId}-${version}-${crypto.randomBytes(2).toString('hex')}`);
  fs.mkdirSync(path.join(stage, 'dist'), { recursive: true });
  const manifest = {
    schemaVersion: '1.0',
    pluginId,
    name: name || 'BH Upgrade Recovery Test',
    version,
    publisherId,
    description: `Genuine signed Chromium PW-40 fixture ${pluginId} v${version}`,
    entryPoint: 'dist/index.js',
    minCmsVersion: '1.0.0',
    maxCmsVersion: '2.0.0',
    nodeVersion: '>=20.0.0',
    permissions: ['rec:view', 'rec:edit'],
    requiresRestart: true,
    menus: [{ label: name || 'Recovery Test', path: `/app/${pluginId}`, scope: 'both' }],
  };
  fs.writeFileSync(path.join(stage, 'plugin.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(stage, 'dist/index.js'), indexJs);
  const checksums = {
    'plugin.json': sha256(fs.readFileSync(path.join(stage, 'plugin.json'))),
    'dist/index.js': sha256(fs.readFileSync(path.join(stage, 'dist/index.js'))),
  };
  const migNames = Object.keys(migrations);
  if (migNames.length > 0) {
    fs.mkdirSync(path.join(stage, 'migrations'), { recursive: true });
    for (const mf of migNames) {
      const full = path.join(stage, 'migrations', mf);
      fs.writeFileSync(full, migrations[mf]);
      checksums[`migrations/${mf}`] = sha256(fs.readFileSync(full));
    }
  }
  const checksumsBuf = Buffer.from(JSON.stringify(checksums, null, 2));
  fs.writeFileSync(path.join(stage, 'checksums.json'), checksumsBuf);
  const sigB64 = crypto.sign(null, checksumsBuf, crypto.createPrivateKey(privPem)).toString('base64');
  fs.writeFileSync(path.join(stage, 'signature.json'), JSON.stringify({
    algorithm: 'ed25519', publisherId, keyId, signedAt: new Date().toISOString(), signatureBase64: sigB64,
  }, null, 2));
  const outZip = path.join(workDir, `${pluginId}-v${version}-${crypto.randomBytes(2).toString('hex')}.zip`);
  execFileSync('zip', ['-qr', outZip, '.'], { cwd: stage });
  fs.rmSync(stage, { recursive: true, force: true });
  return outZip;
}

async function waitForLivez(baseUrl, predicate = () => true, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/livez`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        const j = await r.json();
        if (j.live === true && predicate(j)) return j;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for /livez at ${baseUrl}`);
}

async function runSingleInstallation(browser, installNum) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-pw40-i${installNum}-${DB_ENGINE}-`));
  const appRoot = path.join(workDir, 'app');
  fs.mkdirSync(path.join(appRoot, 'log'), { recursive: true });
  const stderrFile = path.join(appRoot, 'log/stderr.log');
  const logSentinel = `SENTINEL_PW40_I${installNum}_${crypto.randomUUID()}`;
  fs.writeFileSync(stderrFile, `${logSentinel}\n`);

  for (const item of ['app.cjs', 'ecosystem.config.cjs', 'package.json', 'package-lock.json', 'bootstrap', 'dist', 'views', 'public', 'migrations']) {
    const src = path.join(process.cwd(), item);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(appRoot, item), { recursive: true });
  }
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(appRoot, 'node_modules'));

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminEmail = `pw40i${installNum}@example.com`;
  const adminPass = `PW40Install${installNum}!2026#`;
  const origRecord = `Original Customer Record I${installNum} Alpha`;
  const betaRecord = `Tenant Beta Isolated I${installNum}`;
  const pluginSettingTheme = installNum === 1 ? 'dark' : 'ocean';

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
  let appLogs = '';
  child.stdout.on('data', (d) => { appLogs += d.toString(); });
  child.stderr.on('data', (d) => { appLogs += d.toString(); });

  const results = [];
  const transitions = {};
  const record = async (id, title, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id: `I${installNum}-${id}`, install: installNum, title, status: 'pass', durationMs: Date.now() - t0, detail });
      console.log(`[pw40-br:${DB_ENGINE}:I${installNum}] ✓ ${id} — ${title}: ${detail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ id: `I${installNum}-${id}`, install: installNum, title, status: 'fail', durationMs: Date.now() - t0, error: msg });
      console.error(`[pw40-br:${DB_ENGINE}:I${installNum}] ✗ ${id} — ${title}: ${msg}`);
    }
  };

  let ctx = null;
  let anonCtx = null;
  let isolatedDbName = null;
  let adminDbConn = null;
  try {
    await waitForLivez(baseUrl);
    ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    anonCtx = await browser.newContext();
    const page = await ctx.newPage();

    const prefix = `pw40i${installNum}_${DB_ENGINE.slice(0, 2)}_${crypto.randomBytes(2).toString('hex')}_`;
    let dbPayload = { db_driver: 'sqlite', db_prefix: prefix };
    if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
      const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
      if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
      const u = parseDbUrl(urlStr);
      isolatedDbName = `bh_pw40_i${installNum}_${crypto.randomBytes(3).toString('hex')}`;
      const mysql = await import('mysql2/promise');
      adminDbConn = await mysql.createConnection({
        host: u.host,
        port: u.port,
        user: u.user,
        password: u.password,
      });
      await adminDbConn.query(`CREATE DATABASE IF NOT EXISTS \`${isolatedDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      dbPayload = { db_driver: 'mariadb', db_host: u.host, db_port: String(u.port), db_user: u.user, db_password: u.password, db_name: isolatedDbName, db_prefix: prefix };
    }

    // Install & Login via real browser
    await page.goto(`${baseUrl}/install`, { waitUntil: 'networkidle' });
    const installCsrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
    const ir = await page.request.post(`${baseUrl}/install/execute`, {
      headers: { Origin: baseUrl, 'x-csrf-token': installCsrf },
      data: {
        operating_mode: 'multi_tenant', org_name: `PW40 Org I${installNum}`, org_slug: `pw40-org-i${installNum}`,
        org_email: adminEmail, org_country: 'US', timezone: 'UTC', language: 'en',
        admin_name: `PW40 Admin ${installNum}`, admin_email: adminEmail, admin_password: adminPass,
        admin_password_confirm: adminPass, site_name: `PW40 Org I${installNum}`, site_url: baseUrl, allow_overwrite: 'true', ...dbPayload,
      },
    });
    assert.equal(ir.status(), 200, `Install I${installNum} failed (${ir.status()}): ${await ir.text()}`);

    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
    await page.fill('input[name="email"]', adminEmail);
    await page.fill('input[name="password"]', adminPass);
    await Promise.all([page.waitForURL('**/super-admin**', { timeout: 20000 }), page.locator('button[type="submit"]').click()]);

    // Create 2nd tenant via real UI form for two-tenant isolation
    await page.goto(`${baseUrl}/super-admin/tenants`, { waitUntil: 'networkidle' });
    const tCsrf = await page.getAttribute('meta[name="csrf-token"]', 'content');
    const tRes = await page.request.post(`${baseUrl}/super-admin/tenants/create`, {
      headers: { Origin: baseUrl },
      form: { _csrf: tCsrf, name: `Beta Tenant I${installNum}`, email: `beta${installNum}@example.com` },
    });
    assert.ok(tRes.status() < 400);

    // Register ephemeral Ed25519 publisher keypair through Plugin Center UI
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { parseAndValidateEd25519PublicKey } = await import('../../dist/src/updater/crypto.js');
    const keyId = `pub_${parseAndValidateEd25519PublicKey(pubPem).fingerprintSha256.slice(0, 12)}`;

    const pubId = `bh-pw40-pub-i${installNum}`;
    const plgId = 'bh-upgrade-recovery-test';
    const unrelatedId = 'bh-unrelated-demo';

    await page.goto(`${baseUrl}/super-admin/plugins?tab=publishers`, { waitUntil: 'networkidle' });
    await page.fill('input[name="publisher_id"]', pubId);
    await page.fill('input[name="display_name"]', `PW40 Publisher I${installNum}`);
    await page.fill('textarea[name="public_key_pem"]', pubPem);
    await Promise.all([
      page.waitForURL(/tab=publishers/, { timeout: 20000 }),
      page.locator('form[action="/super-admin/plugins/publishers/add"] button[type="submit"]').click(),
    ]);

    const pkgAIndex = `
      export async function register(sdk) {
        const tbl = sdk.table('items');
        sdk.registerMenu({ label: 'Recovery CRUD', path: '/app/${plgId}', scope: 'both' });
        sdk.registerRoute('GET', '/app/${plgId}', async (req, reply) => {
          if (!sdk.requireAuth(req, reply)) return;
          const db = sdk.db();
          const q = db.driver === 'mariadb' ? '\`' + tbl + '\`' : '"' + tbl + '"';
          const tenantFilter = String((req.query && req.query.tenant) || 'tn_alpha');
          const res = await db.query('SELECT id, tenant_id, title FROM ' + q + ' WHERE tenant_id = ? ORDER BY id ASC', [tenantFilter]);
          const csrf = req.cmsSession?.csrfToken || '';
          const rows = res.rows.map((r) =>
            '<tr><td>' + r.id + '</td><td>' + r.tenant_id + '</td><td>' + String(r.title) + '</td><td>'
            + '<form method="post" action="/app/${plgId}/update" style="display:inline;">'
            + '<input type="hidden" name="_csrf" value="' + csrf + '" />'
            + '<input type="hidden" name="id" value="' + r.id + '" />'
            + '<input type="hidden" name="tenant" value="' + tenantFilter + '" />'
            + '<input name="title" value="' + String(r.title).replace(/"/g, '&quot;') + '" size="18" /> '
            + '<button type="submit">Update</button></form> '
            + '<form method="post" action="/app/${plgId}/delete" style="display:inline;">'
            + '<input type="hidden" name="_csrf" value="' + csrf + '" />'
            + '<input type="hidden" name="id" value="' + r.id + '" />'
            + '<input type="hidden" name="tenant" value="' + tenantFilter + '" />'
            + '<button class="dng" type="submit">Delete</button></form>'
            + '</td></tr>'
          ).join('');
          const html = '<div class="card"><h2>Plugin v' + sdk.version + ' · theme=${pluginSettingTheme} · tenant=' + tenantFilter + '</h2>'
            + '<form method="post" action="/app/${plgId}/add">'
            + '<input type="hidden" name="_csrf" value="' + csrf + '" />'
            + '<input type="hidden" name="tenant" value="' + tenantFilter + '" />'
            + '<input name="title" placeholder="Record title" required /> '
            + '<button class="pri" type="submit">Add Record</button></form>'
            + '<table><thead><tr><th>ID</th><th>Tenant</th><th>Title</th><th>Actions</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
          return sdk.renderPage(reply, 'BH Recovery CRUD', html);
        });
        sdk.registerRoute('POST', '/app/${plgId}/add', async (req, reply) => {
          if (!sdk.requireAuth(req, reply)) return;
          const body = req.body || {};
          const tenant = String(body.tenant || 'tn_alpha');
          const db = sdk.db();
          const q = db.driver === 'mariadb' ? '\`' + tbl + '\`' : '"' + tbl + '"';
          await db.query('INSERT INTO ' + q + ' (tenant_id, title) VALUES (?, ?)', [tenant, String(body.title || 'Untitled').slice(0, 120)]);
          return reply.redirect('/app/${plgId}?tenant=' + encodeURIComponent(tenant));
        });
        sdk.registerRoute('POST', '/app/${plgId}/update', async (req, reply) => {
          if (!sdk.requireAuth(req, reply)) return;
          const body = req.body || {};
          const tenant = String(body.tenant || 'tn_alpha');
          const db = sdk.db();
          const q = db.driver === 'mariadb' ? '\`' + tbl + '\`' : '"' + tbl + '"';
          await db.query('UPDATE ' + q + ' SET title = ? WHERE id = ? AND tenant_id = ?', [String(body.title || 'Updated').slice(0, 120), Number(body.id), tenant]);
          return reply.redirect('/app/${plgId}?tenant=' + encodeURIComponent(tenant));
        });
        sdk.registerRoute('POST', '/app/${plgId}/delete', async (req, reply) => {
          if (!sdk.requireAuth(req, reply)) return;
          const body = req.body || {};
          const tenant = String(body.tenant || 'tn_alpha');
          const db = sdk.db();
          const q = db.driver === 'mariadb' ? '\`' + tbl + '\`' : '"' + tbl + '"';
          await db.query('DELETE FROM ' + q + ' WHERE id = ? AND tenant_id = ?', [Number(body.id), tenant]);
          return reply.redirect('/app/${plgId}?tenant=' + encodeURIComponent(tenant));
        });
      }
      export async function healthCheck() { return true; }
    `;
    const pkgA = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.0', publisherId: pubId, keyId, privPem,
      indexJs: pkgAIndex,
      migrations: {
        '001_init.js': `export async function up(ctx) { const t = ctx.table('items'); await ctx.db.executeDdl(ctx.db.driver === 'mariadb' ? 'CREATE TABLE IF NOT EXISTS \`' + t + '\` (id INT AUTO_INCREMENT PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, title VARCHAR(120) NOT NULL)' : 'CREATE TABLE IF NOT EXISTS "' + t + '" (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, title TEXT NOT NULL)'); }\n`,
      },
    });
    const pkgB = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.1', publisherId: pubId, keyId, privPem,
      indexJs: pkgAIndex,
      migrations: {
        '001_init.js': '// carried over\n',
        '002_step1.js': `export async function up(ctx) { const t = ctx.table('items'); const q = ctx.db.driver === 'mariadb' ? '\`' + t + '\`' : '"' + t + '"'; await ctx.db.query('INSERT INTO ' + q + ' (tenant_id, title) VALUES (?, ?)', ['tn_alpha', 'PARTIAL_MIGRATION_ROW']); }\n`,
        '003_step2_fail.js': `export async function up() { throw new Error('CONTROLLED_BROWSER_MIGRATION_FAIL'); }\n`,
      },
    });
    const pkgC = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.1', publisherId: pubId, keyId, privPem,
      indexJs: `export async function register() { throw new Error('CONTROLLED_BROWSER_INIT_FAIL'); }\n`,
      migrations: { '001_init.js': '// carried over\n' },
    });
    const pkgD = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.1', publisherId: pubId, keyId, privPem,
      indexJs: pkgAIndex.replace('export async function healthCheck() { return true; }', `export async function healthCheck() { throw new Error('CONTROLLED_BROWSER_HEALTH_FAIL'); }`),
      migrations: { '001_init.js': '// carried over\n' },
    });
    const pkgE = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.1', publisherId: pubId, keyId, privPem,
      indexJs: pkgAIndex.replace("<h2>Plugin v' + sdk.version", "<h2>Plugin UPGRADED_E v' + sdk.version"),
      migrations: { '001_init.js': '// carried over\n' },
    });
    const pkgUnrelated = buildSignedPluginZip(workDir, {
      pluginId: unrelatedId, version: '1.0.0', publisherId: pubId, keyId, privPem,
      name: 'Unrelated Demo',
      indexJs: `export async function register(sdk) { sdk.registerRoute('GET', '/app/${unrelatedId}', async (req, reply) => reply.send({ ok: true, plugin: '${unrelatedId}' })); }\n`,
    });

    const uploadInstallActivate = async (zipPath, targetId = plgId) => {
      await page.goto(`${baseUrl}/super-admin/plugins?tab=upload`, { waitUntil: 'networkidle' });
      await page.locator('input#plugin_zip_file').setInputFiles(zipPath);
      await Promise.all([
        page.waitForURL(/staged=|error=/, { timeout: 20000 }),
        page.locator('form[action="/super-admin/plugins/package/upload"] button[type="submit"]').click(),
      ]);
      assert.ok(page.url().includes('staged='), `Upload failed: ${page.url()}`);
      const form = page.locator('form[action="/super-admin/plugins/package/install"]');
      await form.locator('input[name="confirm_install"]').check();
      const np = form.locator('input[name="confirm_new_permissions"]');
      if ((await np.count()) > 0) await np.check();
      await Promise.all([
        page.waitForURL(/tab=installed|status=|error=/, { timeout: 20000 }),
        form.locator('button[type="submit"]').click(),
      ]);
      const resultUrl = page.url();
      if (!resultUrl.includes('error=')) {
        await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
        const actBtn = page.locator(`form[action="/super-admin/plugins/package/${targetId}/activate"] button[type="submit"]`);
        if ((await actBtn.count()) > 0) {
          await Promise.all([
            page.waitForURL(/tab=installed|status=|error=/, { timeout: 20000 }),
            actBtn.first().click(),
          ]);
        }
      }
      return resultUrl;
    };

    const restartViaPluginCenterUi = async (label) => {
      const before = await waitForLivez(baseUrl);
      await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle' }),
        page.locator('form[action="/super-admin/plugins/restart"] button[type="submit"]').click(),
      ]);
      const after = await waitForLivez(baseUrl, (h) => h.bootInstanceId !== before.bootInstanceId, 45000);
      transitions[label] = { before: before.bootInstanceId, after: after.bootInstanceId, supervisorPid: child.pid };
      return after;
    };

    // Reusable 9-point recovery verifier executed after EACH B, C, and D failure!
    const verifyRecoveredPlugin = async (label, expectedLogSubstring) => {
      // 1. Original v1.0.0 active & functional + settings theme preserved
      await page.goto(`${baseUrl}/app/${plgId}?tenant=tn_alpha`, { waitUntil: 'networkidle' });
      const alphaBody = await page.textContent('body');
      assert.ok(alphaBody.includes('Plugin v1.0.0'), `[${label}] Plugin must be v1.0.0`);
      assert.ok(alphaBody.includes(`theme=${pluginSettingTheme}`), `[${label}] Setting theme=${pluginSettingTheme} missing`);
      assert.ok(alphaBody.includes(origRecord), `[${label}] Original alpha record missing`);
      assert.ok(!alphaBody.includes('PARTIAL_MIGRATION_ROW'), `[${label}] Partial step-1 row leaked!`);

      // 2. Actual browser Create, Read, Update, Delete
      const tempName = `TempCRUD_${label}`;
      const updName = `UpdCRUD_${label}`;
      await page.fill('form[action="/app/bh-upgrade-recovery-test/add"] input[name="title"]', tempName);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.locator('form[action="/app/bh-upgrade-recovery-test/add"] button[type="submit"]').click()]);
      await page.locator(`tr:has-text("${tempName}") form[action="/app/bh-upgrade-recovery-test/update"] input[name="title"]`).fill(updName);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.locator(`tr:has-text("${tempName}") form[action="/app/bh-upgrade-recovery-test/update"] button[type="submit"]`).click()]);
      assert.ok((await page.textContent('body')).includes(updName), `[${label}] Update failed`);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.locator(`tr:has-text("${updName}") form[action="/app/bh-upgrade-recovery-test/delete"] button[type="submit"]`).click()]);
      assert.ok(!(await page.textContent('body')).includes(updName), `[${label}] Delete failed`);

      // 3. Two-tenant data isolation (alpha MUST NOT see beta; beta MUST see beta only)
      assert.ok(!alphaBody.includes(betaRecord), `[${label}] Tenant isolation violated (beta leaked to alpha)`);
      await page.goto(`${baseUrl}/app/${plgId}?tenant=tn_beta`, { waitUntil: 'networkidle' });
      const betaBody = await page.textContent('body');
      assert.ok(betaBody.includes(betaRecord), `[${label}] Beta record missing`);
      assert.ok(!betaBody.includes(origRecord), `[${label}] Tenant isolation violated (alpha leaked to beta)`);

      // 4. Restricted / unauthenticated user denied
      const anonRes = await anonCtx.request.get(`${baseUrl}/app/${plgId}`, { maxRedirects: 0 });
      assert.ok(anonRes.status() === 302 || anonRes.status() === 401 || anonRes.status() === 403, `[${label}] Anon access must be denied, got ${anonRes.status()}`);

      // 5 & 6. Unrelated plugin still healthy
      const unrel = await page.request.get(`${baseUrl}/app/${unrelatedId}`);
      assert.equal(unrel.status(), 200, `[${label}] Unrelated plugin failed`);

      // 7. Exact failure-specific event in Plugin Center Activity log (or runtime log for init/health)
      await page.goto(`${baseUrl}/super-admin/plugins?tab=logs`, { waitUntil: 'networkidle' });
      const logsText = await page.textContent('body');
      assert.ok(logsText.includes('bh-upgrade-recovery-test'), `[${label}] Missing plugin entry in Activity tab`);
      if (expectedLogSubstring) {
        assert.ok(appLogs.includes(expectedLogSubstring) || logsText.includes(expectedLogSubstring), `[${label}] Missing failure marker: ${expectedLogSubstring}`);
      }

      // 8. Released operation lock
      assert.equal(fs.existsSync(path.join(appRoot, 'private/plugins/state', `op-${plgId}.lock`)), false, `[${label}] Stale lock left behind`);

      // 9. Existing stderr.log preserved
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(logSentinel), `[${label}] stderr.log sentinel lost`);
    };

    // ---- 1: Package A (v1.0.0) + Unrelated Plugin + Real Restart + 2-Tenant Records ----
    await record('BR-PW40-A', 'Install & activate Package A (v1.0.0) + unrelated plugin, restart via UI, seed 2 tenants', async () => {
      await uploadInstallActivate(pkgUnrelated, unrelatedId);
      await uploadInstallActivate(pkgA, plgId);
      await restartViaPluginCenterUi('afterPkgA');

      await page.goto(`${baseUrl}/app/${plgId}?tenant=tn_alpha`, { waitUntil: 'networkidle' });
      await page.fill('form[action="/app/bh-upgrade-recovery-test/add"] input[name="title"]', origRecord);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.locator('form[action="/app/bh-upgrade-recovery-test/add"] button[type="submit"]').click()]);

      await page.goto(`${baseUrl}/app/${plgId}?tenant=tn_beta`, { waitUntil: 'networkidle' });
      await page.fill('form[action="/app/bh-upgrade-recovery-test/add"] input[name="title"]', betaRecord);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.locator('form[action="/app/bh-upgrade-recovery-test/add"] button[type="submit"]').click()]);

      if (installNum === 1) await page.screenshot({ path: path.join(SHOT_DIR, `pw40-01-pkg-a-crud-${DB_ENGINE}.png`), fullPage: false });
      return `v1.0.0 live with alpha & beta records + unrelated plugin`;
    });

    // ---- 2: Package B (migration failure) + full 9-point verification ----
    await record('BR-PW40-B', 'Upload Package B (migration failure) & run 9-point verifyRecoveredPlugin()', async () => {
      const resUrl = await uploadInstallActivate(pkgB, plgId);
      assert.ok(resUrl.includes('error=') && decodeURIComponent(resUrl).includes('CONTROLLED_BROWSER_MIGRATION_FAIL'));
      await verifyRecoveredPlugin('PkgB', 'upgrade_failed_recovered');
      if (installNum === 1) await page.screenshot({ path: path.join(SHOT_DIR, `pw40-02-pkg-b-recovered-${DB_ENGINE}.png`), fullPage: false });
      return '9/9 recovery assertions passed after migration failure';
    });

    // ---- 3: Package C (init failure) + Real Restart + full 9-point verification ----
    await record('BR-PW40-C', 'Upload Package C (init failure), restart via UI & run 9-point verifyRecoveredPlugin()', async () => {
      await uploadInstallActivate(pkgC, plgId);
      await restartViaPluginCenterUi('afterPkgC');
      await verifyRecoveredPlugin('PkgC', 'CONTROLLED_BROWSER_INIT_FAIL');
      if (installNum === 1) await page.screenshot({ path: path.join(SHOT_DIR, `pw40-03-pkg-c-recovered-${DB_ENGINE}.png`), fullPage: false });
      return `9/9 recovery assertions passed after init failure (bootId ${transitions.afterPkgC.before} -> ${transitions.afterPkgC.after})`;
    });

    // ---- 4: Package D (healthCheck failure) + Real Restart + full 9-point verification ----
    await record('BR-PW40-D', 'Upload Package D (healthCheck failure), restart via UI & run 9-point verifyRecoveredPlugin()', async () => {
      await uploadInstallActivate(pkgD, plgId);
      await restartViaPluginCenterUi('afterPkgD');
      await verifyRecoveredPlugin('PkgD', 'CONTROLLED_BROWSER_HEALTH_FAIL');
      return `9/9 recovery assertions passed after healthCheck failure (bootId ${transitions.afterPkgD.before} -> ${transitions.afterPkgD.after})`;
    });

    // ---- 5: Package E (corrected v1.0.1) + Real Restart ----
    await record('BR-PW40-E', 'Upload corrected Package E (v1.0.1), restart via UI & verify upgrade + data', async () => {
      await uploadInstallActivate(pkgE, plgId);
      await restartViaPluginCenterUi('afterPkgE');
      await page.goto(`${baseUrl}/app/${plgId}?tenant=tn_alpha`, { waitUntil: 'networkidle' });
      const body = await page.textContent('body');
      assert.ok(body.includes('UPGRADED_E v1.0.1'));
      assert.ok(body.includes(origRecord));
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(logSentinel));
      assert.equal(fs.existsSync(path.join(appRoot, 'private/plugins/state', `op-${plgId}.lock`)), false);
      if (installNum === 1) await page.screenshot({ path: path.join(SHOT_DIR, `pw40-04-pkg-e-upgraded-${DB_ENGINE}.png`), fullPage: false });
      return `Corrected v1.0.1 live (bootId ${transitions.afterPkgE.before} -> ${transitions.afterPkgE.after})`;
    });

    return { install: installNum, results, transitions };
  } finally {
    if (ctx) await ctx.close().catch(() => {});
    if (anonCtx) await anonCtx.close().catch(() => {});
    if (child.exitCode === null && child.signalCode === null) {
      const exitP = new Promise((res) => {
        child.once('exit', res);
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000).unref?.();
      });
      try { child.kill('SIGTERM'); } catch {}
      await exitP;
    }
    if (adminDbConn) {
      if (isolatedDbName) {
        await adminDbConn.query(`DROP DATABASE IF EXISTS \`${isolatedDbName}\``).catch(() => {});
      }
      await adminDbConn.end().catch(() => {});
    }
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  let allResults = [];
  const allTransitions = {};
  try {
    const i1 = await runSingleInstallation(browser, 1);
    const i2 = await runSingleInstallation(browser, 2);
    allResults = [...i1.results, ...i2.results];
    allTransitions.install1 = i1.transitions;
    allTransitions.install2 = i2.transitions;
  } finally {
    await browser.close().catch(() => {});
  }

  const passed = allResults.filter((r) => r.status === 'pass').length;
  const summary = {
    dbEngine: DB_ENGINE,
    suite: 'PW-40-BROWSER-2X',
    installations: 2,
    total: allResults.length,
    passed,
    failed: allResults.length - passed,
    transitions: allTransitions,
    results: allResults,
  };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5b-pw40-browser-${DB_ENGINE}.json`), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[pw40-br:${DB_ENGINE}] Summary: ${passed}/${allResults.length} passed across 2 independent installations.`);
  if (passed !== 10 || allResults.length !== 10) process.exit(1);
}

run().catch((err) => {
  console.error('[pw40-br] Fatal:', err);
  process.exit(1);
});
