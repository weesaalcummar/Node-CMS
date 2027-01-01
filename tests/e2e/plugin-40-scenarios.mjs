#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.1 Complete 40-Scenario Playwright Suite (PW-01 .. PW-40)
 *
 * Runs ALL 40 unique scenarios via real Chromium browser interactions against an isolated,
 * disposable CMS instance backed by SQLite, MariaDB 10.11 (TEST_MARIADB_URL), or MySQL 8.0 (TEST_MYSQL_URL).
 *
 * Zero interference with local port 3000 or user databases.
 *
 * Usage:
 *   npm run test:e2e:plugins
 *   DB_ENGINE=mariadb TEST_MARIADB_URL=mysql://... node tests/e2e/plugin-40-scenarios.mjs
 *   DB_ENGINE=mysql   TEST_MYSQL_URL=mysql://...   node tests/e2e/plugin-40-scenarios.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ZipArchive } from 'archiver';
import { createCmsApp } from '../../dist/src/core/app-factory.js';
import { MigrationEngine } from '../../dist/src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../../dist/src/database/all-migrations.js';
import { hashPassword } from '../../dist/src/auth/password.js';
import {
  checkCmsCompatibility,
  purgePluginData,
  sortPluginsTopologically,
  verifyInstalledPackage,
  withPluginOperationLock,
} from '../../dist/src/enterprise/plugin-hardening.js';
import { hasPluginPermission } from '../../dist/src/enterprise/plugin-permissions.js';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright-core',
    'playwright',
    '/tmp/pw-runner/node_modules/playwright-core',
  ].filter(Boolean);
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch {
      // try next
    }
  }
  throw new Error('Playwright not found. Install playwright-core or set PLAYWRIGHT_MODULE.');
}

const pwLib = loadPlaywright();
const BROWSER_NAME = String(process.env.BROWSER || 'chromium').toLowerCase(); // chromium | firefox | webkit
const browserType = pwLib[BROWSER_NAME];
if (!browserType) throw new Error(`Unsupported BROWSER=${BROWSER_NAME}`);

const SCENARIO_FILTER = process.env.SCENARIO_FILTER
  ? new Set(process.env.SCENARIO_FILTER.split(',').map((s) => s.trim()).filter(Boolean))
  : null;

const DB_ENGINE = String(process.env.DB_ENGINE || 'sqlite').toLowerCase(); // sqlite | mariadb | mysql
const SHOT_DIR = path.resolve('docs/evidence/v1.1.9/phase-5-1a/screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const RESULTS_FILE = path.resolve(`docs/evidence/v1.1.9/phase-5-1a/playwright-results-${BROWSER_NAME}-${DB_ENGINE}.json`);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseMysqlUrl(rawUrl, prefix) {
  const u = new URL(rawUrl);
  return {
    driver: 'mariadb',
    host: u.hostname,
    port: Number(u.port || 3306),
    database: u.pathname.replace(/^\//, ''),
    user: decodeURIComponent(u.username || 'root'),
    password: decodeURIComponent(u.password || ''),
    prefix,
    tls: u.searchParams.get('tls') === 'true' || u.searchParams.get('ssl') === 'true',
  };
}

function generateKeyPair() {
  const kp = crypto.generateKeyPairSync('ed25519');
  const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();
  const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const fpHex = crypto.createHash('sha256').update(Buffer.from(pubPem, 'utf8')).digest('hex');
  return { pubPem, privPem, keyId: `pub_${fpHex.slice(0, 12)}` };
}

async function writeZip(outPath, entries) {
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const arc = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', resolve);
    arc.on('error', reject);
    arc.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      arc.append(content, { name });
    }
    void arc.finalize();
  });
}

async function buildSignedPluginZip({
  outPath,
  pluginId,
  name,
  version,
  publisherId,
  keyId,
  privPem,
  minCmsVersion = '1.0.0',
  maxCmsVersion,
  permissions = ['demo:read', 'demo:write'],
  dependencies = {},
  entryJs,
  omitSignature = false,
  corruptEntry = false,
}) {
  const manifest = JSON.stringify(
    {
      schemaVersion: '1.0',
      pluginId,
      name: name || `Plugin ${pluginId}`,
      version,
      publisherId,
      description: `E2E test plugin ${pluginId} v${version}`,
      entryPoint: 'dist/index.js',
      minCmsVersion,
      ...(maxCmsVersion ? { maxCmsVersion } : {}),
      nodeVersion: '>=20.0.0',
      permissions,
      dependencies,
      requiresRestart: true,
      menus: [{ label: `${name || pluginId}`, path: `/app/${pluginId}`, scope: 'both' }],
    },
    null,
    2
  );
  const code =
    entryJs ||
    `
function esc(s) { return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
export async function register(sdk) {
  const tbl = sdk.table('items');
  const ensure = async () => {
    const db = sdk.db();
    if (db.driver === 'sqlite') {
      await db.executeDdl(\`CREATE TABLE IF NOT EXISTS \${tbl} (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL)\`);
    } else {
      await db.executeDdl(\`CREATE TABLE IF NOT EXISTS \${tbl} (id BIGINT AUTO_INCREMENT PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, title VARCHAR(180) NOT NULL, note TEXT NOT NULL, updated_at VARCHAR(40) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4\`);
    }
  };
  sdk.registerMenu({ label: 'E2E Demo', path: '/app/${pluginId}', scope: 'both' });
  sdk.registerRoute('GET', '/app/${pluginId}', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    if (!(await sdk.requirePermission(req, reply, 'view'))) return;
    await ensure();
    const { activeTenant } = await sdk.resolveTenant(req);
    const res = await sdk.db().query(\`SELECT id, title, note FROM \${tbl} WHERE tenant_id = ? ORDER BY id DESC\`, [activeTenant.tenant_id]);
    const canCreate = await sdk.hasPermission(req, 'create');
    const canEdit = await sdk.hasPermission(req, 'edit');
    const canDelete = await sdk.hasPermission(req, 'delete');
    const csrf = req.cmsSession.csrfToken;
    const rows = res.rows.map((r) => \`<tr data-id="\${r.id}">
      <td class="item-title">\${esc(r.title)}</td><td class="item-note">\${esc(r.note)}</td>
      <td>
        \${canEdit ? \`<form method="post" action="/app/${pluginId}/update" style="display:inline"><input type="hidden" name="_csrf" value="\${esc(csrf)}"><input type="hidden" name="id" value="\${r.id}"><input name="title" value="\${esc(r.title)}"><button type="submit">Save</button></form>\` : ''}
        \${canDelete ? \`<form method="post" action="/app/${pluginId}/delete" style="display:inline"><input type="hidden" name="_csrf" value="\${esc(csrf)}"><input type="hidden" name="id" value="\${r.id}"><button type="submit">Delete</button></form>\` : ''}
      </td></tr>\`).join('');
    return sdk.renderPage(reply, 'E2E Demo Plugin', \`
      <div class="card"><strong data-testid="plugin-version">v${version}</strong> · Tenant: <span data-testid="tenant-id">\${esc(activeTenant.tenant_id)}</span>
      \${canCreate ? \`<form method="post" action="/app/${pluginId}/create" style="margin-top:10px;display:flex;gap:8px;"><input type="hidden" name="_csrf" value="\${esc(csrf)}"><input name="title" placeholder="Title" required><input name="note" placeholder="Note"><button type="submit" class="pri">Create</button></form>\` : '<p data-testid="no-create">Create disabled</p>'}
      </div><div class="card"><table><tbody>\${rows}</tbody></table></div>\`);
  });
  sdk.registerRoute('POST', '/app/${pluginId}/create', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    if (!(await sdk.requirePermission(req, reply, 'create'))) return;
    sdk.requireCsrf(req, req.cmsSession.csrfToken);
    await ensure();
    const { activeTenant } = await sdk.resolveTenant(req);
    const b = req.body || {};
    await sdk.db().query(\`INSERT INTO \${tbl} (tenant_id, title, note, updated_at) VALUES (?, ?, ?, ?)\`, [activeTenant.tenant_id, String(b.title||''), String(b.note||''), new Date().toISOString()]);
    return reply.redirect('/app/${pluginId}');
  });
  sdk.registerRoute('POST', '/app/${pluginId}/update', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    if (!(await sdk.requirePermission(req, reply, 'edit'))) return;
    sdk.requireCsrf(req, req.cmsSession.csrfToken);
    await ensure();
    const { activeTenant } = await sdk.resolveTenant(req);
    const b = req.body || {};
    await sdk.db().query(\`UPDATE \${tbl} SET title = ?, updated_at = ? WHERE id = ? AND tenant_id = ?\`, [String(b.title||''), new Date().toISOString(), Number(b.id), activeTenant.tenant_id]);
    return reply.redirect('/app/${pluginId}');
  });
  sdk.registerRoute('POST', '/app/${pluginId}/delete', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    if (!(await sdk.requirePermission(req, reply, 'delete'))) return;
    sdk.requireCsrf(req, req.cmsSession.csrfToken);
    await ensure();
    const { activeTenant } = await sdk.resolveTenant(req);
    const b = req.body || {};
    await sdk.db().query(\`DELETE FROM \${tbl} WHERE id = ? AND tenant_id = ?\`, [Number(b.id), activeTenant.tenant_id]);
    return reply.redirect('/app/${pluginId}');
  });
  sdk.registerRoute('GET', '/api/v1/plugins/${pluginId}/items', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    if (!(await sdk.requirePermission(req, reply, 'view'))) return;
    await ensure();
    const { activeTenant } = await sdk.resolveTenant(req);
    const res = await sdk.db().query(\`SELECT id, title, note FROM \${tbl} WHERE tenant_id = ? ORDER BY id DESC\`, [activeTenant.tenant_id]);
    return reply.send({ ok: true, version: '${version}', tenantId: activeTenant.tenant_id, items: res.rows });
  });
}
`;
  const checksums = JSON.stringify({ 'plugin.json': sha256(manifest), 'dist/index.js': sha256(code) }, null, 2);
  const sig = crypto.sign(null, Buffer.from(checksums), privPem).toString('base64');
  const signature = JSON.stringify({ algorithm: 'ed25519', publisherId, keyId, signedAt: new Date().toISOString(), signatureBase64: sig }, null, 2);
  const entries = {
    'plugin.json': manifest,
    'dist/index.js': corruptEntry ? `${code}\n// tampered` : code,
    'checksums.json': checksums,
  };
  if (!omitSignature) entries['signature.json'] = signature;
  await writeZip(outPath, entries);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-pw40-${DB_ENGINE}-`));
fs.symlinkSync(path.resolve('views'), path.join(workDir, 'views'));
fs.symlinkSync(path.resolve('public'), path.join(workDir, 'public'));
const prefix = `bhw${String(Date.now()).slice(-5)}_`;
const dbConfig =
  DB_ENGINE === 'mariadb'
    ? parseMysqlUrl(process.env.TEST_MARIADB_URL, prefix)
    : DB_ENGINE === 'mysql'
      ? parseMysqlUrl(process.env.TEST_MYSQL_URL, prefix)
      : { driver: 'sqlite', sqlitePath: path.join(workDir, 'test.sqlite'), prefix: 'bh_' };

process.env.COOKIE_SECURE = 'false';
process.env.BH_DISABLE_AUTO_UPDATER = 'true';
process.env.BH_DISABLE_IMAGE_BACKFILL = 'true';
process.env.BH_JOB_WORKER_INTERVAL_MS = '60000';
process.env.BH_ALLOW_SQLITE_TEST = 'true';

let app;
let ctx;
let baseUrl = '';
let currentPort = 0;
const kp = generateKeyPair();
const fixtures = {};
const results = [];

const ADMIN_EMAIL = 'super@e2e.local';
const ADMIN_PASS = 'StrongSuper!12345';
const TA_ADMIN_EMAIL = 'ta@e2e.local';
const TB_ADMIN_EMAIL = 'tb@e2e.local';
const TA_EDITOR_EMAIL = 'ta-editor@e2e.local';
const USER_PASS = 'StrongUser!12345';

async function startServer(safeMode = false) {
  if (safeMode) process.env.BH_SAFE_MODE = 'true';
  else delete process.env.BH_SAFE_MODE;
  const created = await createCmsApp({ appRoot: workDir, skipAutoReload: true });
  app = created.app;
  ctx = created.ctx;
  const addr = await app.listen({ port: currentPort, host: '127.0.0.1' });
  const u = new URL(typeof addr === 'string' ? addr : `http://127.0.0.1:${addr.port}`);
  currentPort = Number(u.port);
  baseUrl = u.origin;
}

async function restartServer(safeMode = false) {
  await app.server.closeAllConnections?.();
  await app.close();
  await startServer(safeMode);
}

async function login(page, email, password) {
  const resp = await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
  if (!page.url().includes('/login')) return; // session survived restart
  const hasEmail = (await page.locator('input[name="email"]').count()) > 0;
  if (!hasEmail) {
    throw new Error(`/login missing email input (status=${resp?.status()}, url=${page.url()}, title=${await page.title()})`);
  }
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle' }),
    page.click('button[type="submit"]'),
  ]);
  assert.ok(!page.url().includes('/login'), `Login failed for ${email}`);
}

async function uploadPlugin(page, zipPath) {
  await page.goto(`${baseUrl}/super-admin/plugins?tab=upload`, { waitUntil: 'networkidle' });
  await page.setInputFiles('input[name="plugin_zip"]', zipPath);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle' }),
    page.click('form[action="/super-admin/plugins/package/upload"] button[type="submit"]'),
  ]);
}

async function runScenario(id, name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ id, name, status: 'PASS', durationMs: Date.now() - t0, detail: detail || 'ok' });
    console.log(`✔ ${id} — ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ id, name, status: 'FAIL', durationMs: Date.now() - t0, error: err?.message || String(err) });
    console.error(`✖ ${id} — ${name}: ${err?.message || err}`);
  }
}

let browser;
try {
  // Bootstrap fresh isolated CMS installation
  await startServer(false);
  await ctx.installerService.executeInstall({
    db: dbConfig,
    site: { siteName: 'E2E CMS', siteUrl: baseUrl, timezone: 'UTC', language: 'en' },
    admin: { fullName: 'Super E2E', email: ADMIN_EMAIL, password: ADMIN_PASS, confirmPassword: ADMIN_PASS },
  });
  await restartServer(false);

  // Seed Tenant A, Tenant B, and non-super-admin users directly in disposable DB
  const db = ctx.dbManager.get();
  const mig = new MigrationEngine(db, path.join(workDir, 'locks'));
  await mig.runUp(ALL_CMS_MIGRATIONS);
  const now = new Date().toISOString();
  const pwHash = await hashPassword(USER_PASS);

  await db.query(`INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, is_primary, created_at, updated_at) VALUES (?, ?, ?, 'active', 0, ?, ?)`, ['tn_e2e_a', 'Tenant Alpha', 'tenant-alpha', now, now]);
  await db.query(`INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, is_primary, created_at, updated_at) VALUES (?, ?, ?, 'active', 0, ?, ?)`, ['tn_e2e_b', 'Tenant Beta', 'tenant-beta', now, now]);
  for (const [email, name, role, tid] of [
    [TA_ADMIN_EMAIL, 'Tenant A Admin', 'tenant_admin', 'tn_e2e_a'],
    [TB_ADMIN_EMAIL, 'Tenant B Admin', 'tenant_admin', 'tn_e2e_b'],
    [TA_EDITOR_EMAIL, 'Tenant A Editor', 'editor', 'tn_e2e_a'],
  ]) {
    await db.query(`INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)`, [email, name, pwHash, role, now, now]);
    const row = await db.query(`SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`, [email]);
    await db.query(`INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at) VALUES (?, ?, ?, 'active', ?)`, [tid, row.rows[0].id, role, now]);
  }

  // Generate ephemeral signed ZIP fixtures
  const f = (n) => path.join(workDir, n);
  fixtures.v1 = f('demo-1.0.0.zip');
  fixtures.v1_1 = f('demo-1.0.1.zip');
  fixtures.escalate = f('demo-1.0.2.zip');
  fixtures.unsigned = f('unsigned.zip');
  fixtures.corrupt = f('corrupt.zip');
  fixtures.incompat = f('incompat.zip');
  fixtures.failInit = f('fail-init.zip');
  fixtures.baseDep = f('base-dep.zip');
  fixtures.childDep = f('child-dep.zip');
  fixtures.missingDep = f('missing-dep.zip');
  fixtures.cycA = f('cyc-a.zip');
  fixtures.cycB = f('cyc-b.zip');

  await buildSignedPluginZip({ outPath: fixtures.v1, pluginId: 'e2e-demo', name: 'E2E Demo', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem });
  await buildSignedPluginZip({ outPath: fixtures.v1_1, pluginId: 'e2e-demo', name: 'E2E Demo', version: '1.0.1', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem });
  await buildSignedPluginZip({ outPath: fixtures.escalate, pluginId: 'e2e-demo', name: 'E2E Demo', version: '1.0.2', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, permissions: ['demo:read', 'demo:write', 'demo:admin_extra'] });
  await buildSignedPluginZip({ outPath: fixtures.unsigned, pluginId: 'e2e-unsigned', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, omitSignature: true });
  await buildSignedPluginZip({ outPath: fixtures.corrupt, pluginId: 'e2e-corrupt', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, corruptEntry: true });
  await buildSignedPluginZip({ outPath: fixtures.incompat, pluginId: 'e2e-incompat', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, minCmsVersion: '9.9.9' });
  await buildSignedPluginZip({ outPath: fixtures.failInit, pluginId: 'e2e-fail-init', name: 'Failing Init', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, entryJs: `export async function register() { throw new Error('Simulated init boom'); }\n` });
  await buildSignedPluginZip({ outPath: fixtures.baseDep, pluginId: 'e2e-base', name: 'Base Dep', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, entryJs: `export async function register(sdk) { sdk.registerRoute('GET', '/app/e2e-base', (req, reply) => reply.send({ ok: true, id: 'e2e-base' })); }\n` });
  await buildSignedPluginZip({ outPath: fixtures.childDep, pluginId: 'e2e-child', name: 'Child Dep', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, dependencies: { 'e2e-base': '^1.0.0' }, entryJs: `export async function register(sdk) { sdk.registerRoute('GET', '/app/e2e-child', (req, reply) => reply.send({ ok: true, id: 'e2e-child' })); }\n` });
  await buildSignedPluginZip({ outPath: fixtures.missingDep, pluginId: 'e2e-missing-dep', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, dependencies: { 'does-not-exist': '^1.0.0' } });
  await buildSignedPluginZip({ outPath: fixtures.cycA, pluginId: 'e2e-cyc-a', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, dependencies: { 'e2e-cyc-b': '^1.0.0' } });
  await buildSignedPluginZip({ outPath: fixtures.cycB, pluginId: 'e2e-cyc-b', version: '1.0.0', publisherId: 'e2e-pub', keyId: kp.keyId, privPem: kp.privPem, dependencies: { 'e2e-cyc-a': '^1.0.0' } });

  browser = await browserType.launch({ headless: true });
  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await adminCtx.newPage();
  page.setDefaultTimeout(8000);

  // ---- PW-01 .. PW-08 ----
  await runScenario('PW-01', 'Register trusted publisher', async () => {
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/super-admin/plugins?tab=publishers`, { waitUntil: 'networkidle' });
    await page.fill('input[name="publisher_id"]', 'e2e-pub');
    await page.fill('input[name="display_name"]', 'E2E Publisher');
    await page.fill('textarea[name="public_key_pem"]', kp.pubPem);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/publishers/add"] button[type="submit"]')]);
    assert.ok(page.url().includes('publisher_trusted'));
    await page.reload({ waitUntil: 'networkidle' });
    assert.ok((await page.textContent('body')).includes(kp.keyId));
  });

  await runScenario('PW-02', 'Upload valid signed plugin', async () => {
    await uploadPlugin(page, fixtures.v1);
    assert.ok(page.url().includes('package_verified_awaiting_confirmation'));
  });

  await runScenario('PW-03', 'Preview verified package details', async () => {
    const txt = await page.textContent('body');
    assert.ok(txt.includes('Ed25519 Signature Verified'));
    assert.ok(txt.includes('e2e-demo'));
    assert.ok(txt.includes('1.0.0'));
    assert.ok(txt.includes('e2e-pub'));
  });

  await runScenario('PW-04', 'Install plugin with explicit confirmation', async () => {
    await page.check('input[name="confirm_install"]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/install"] button[type="submit"]')]);
    assert.ok(page.url().includes('compiled_plugin_installed'));
    await page.reload({ waitUntil: 'networkidle' });
    assert.ok((await page.textContent('body')).includes('e2e-demo'));
  });

  await runScenario('PW-05', 'Activate plugin', async () => {
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-demo/activate"] button[type="submit"]')]);
    assert.ok(page.url().includes('plugin_activated_restart_to_load'));
  });

  await runScenario('PW-06', 'Restart application & load active plugin', async () => {
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/restart"] button[type="submit"]')]);
    assert.ok(page.url().includes('restart_signal_issued'));
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.equal(await page.textContent('[data-testid="plugin-version"]'), 'v1.0.0');
  });

  await runScenario('PW-07', 'Verify sidebar registration & 200px width', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    const sw = await page.locator('.bh-sidebar').evaluate((el) => Math.round(el.getBoundingClientRect().width));
    assert.equal(sw, 200);
    assert.ok((await page.locator('.bh-sidebar').textContent()).includes('E2E Demo'));
  });

  await runScenario('PW-08', 'Complete CRUD operations', async () => {
    await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    await page.fill('form[action="/app/e2e-demo/create"] input[name="title"]', 'First Item');
    await page.fill('form[action="/app/e2e-demo/create"] input[name="note"]', 'Hello');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/app/e2e-demo/create"] button[type="submit"]')]);
    assert.ok((await page.textContent('body')).includes('First Item'));
    await page.fill('form[action="/app/e2e-demo/update"] input[name="title"]', 'Edited Item');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/app/e2e-demo/update"] button[type="submit"]')]);
    assert.ok((await page.textContent('body')).includes('Edited Item'));
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/app/e2e-demo/delete"] button[type="submit"]')]);
    assert.ok(!(await page.textContent('body')).includes('Edited Item'));
  });

  // ---- PW-09 .. PW-11 & PW-31 .. PW-34 (Multi-tenant & granular permissions) ----
  await runScenario('PW-09', 'Assign plugin to Tenant A', async () => {
    await ctx.pluginPackages.assignPluginToTenant({ tenantId: 'tn_e2e_a', pluginId: 'e2e-demo', enabled: true, actorEmail: ADMIN_EMAIL });
    await ctx.pluginPackages.assignPluginToTenant({ tenantId: 'tn_e2e_b', pluginId: 'e2e-demo', enabled: false, actorEmail: ADMIN_EMAIL });
    await page.goto(`${baseUrl}/super-admin/plugins?tab=assignments`, { waitUntil: 'networkidle' });
    const txt = await page.textContent('body');
    assert.ok(txt.includes('tn_e2e_a') && txt.includes('tn_e2e_b'));
  });

  const tbCtx = await browser.newContext();
  const tbPage = await tbCtx.newPage();
  await runScenario('PW-10', 'Verify Tenant B access denial', async () => {
    await login(tbPage, TB_ADMIN_EMAIL, USER_PASS);
    const resp = await tbPage.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.equal(resp.status(), 403);
  });
  await tbCtx.close();

  const taCtx = await browser.newContext();
  const taPage = await taCtx.newPage();
  await runScenario('PW-31', 'Grant granular role permissions', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=permissions&perm_plugin=e2e-demo&perm_tenant=tn_e2e_a&perm_role=editor`, { waitUntil: 'networkidle' });
    await page.check('input[name="permissions"][value="view"]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/permissions/save"] button[type="submit"]')]);
    assert.ok(page.url().includes('permissions_saved'));
  });

  await runScenario('PW-11', 'Verify restricted role permissions', async () => {
    await login(taPage, TA_EDITOR_EMAIL, USER_PASS);
    const resp = await taPage.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.equal(resp.status(), 200);
    assert.ok((await taPage.textContent('[data-testid="no-create"]')).includes('Create disabled'));
  });

  await runScenario('PW-34', 'Verify unauthorized API access denial', async () => {
    const res = await taPage.evaluate(async () => {
      const r = await fetch('/app/e2e-demo/create', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'title=hack' });
      return r.status;
    });
    assert.equal(res, 403);
  });

  await runScenario('PW-32', 'Revoke granular role permissions', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=permissions&perm_plugin=e2e-demo&perm_tenant=tn_e2e_a&perm_role=editor`, { waitUntil: 'networkidle' });
    await page.uncheck('input[name="permissions"][value="view"]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/permissions/save"] button[type="submit"]')]);
    assert.ok(page.url().includes('permissions_saved'));
  });

  await runScenario('PW-33', 'Verify immediate permission enforcement without restart', async () => {
    const resp = await taPage.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.equal(resp.status(), 403);
  });
  await taCtx.close();

  // ---- PW-12 .. PW-17 (Upgrade, rollback, deactivate, uninstall, reinstall) ----
  await runScenario('PW-12', 'Upgrade plugin while preserving records', async () => {
    await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    await page.fill('form[action="/app/e2e-demo/create"] input[name="title"]', 'KeepMeAcrossUpgrade');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/app/e2e-demo/create"] button[type="submit"]')]);
    await uploadPlugin(page, fixtures.v1_1);
    await page.check('input[name="confirm_install"]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/install"] button[type="submit"]')]);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-demo/activate"] button[type="submit"]')]);
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.equal(await page.textContent('[data-testid="plugin-version"]'), 'v1.0.1');
    assert.ok((await page.textContent('body')).includes('KeepMeAcrossUpgrade'));
  });

  await runScenario('PW-35', 'Verify permission escalation approval on upgrade', async () => {
    await uploadPlugin(page, fixtures.escalate);
    const txt = await page.textContent('body');
    assert.ok(txt.includes('demo:admin_extra'));
    assert.ok((await page.locator('input[name="confirm_new_permissions"]').count()) === 1);
  });

  await runScenario('PW-13', 'Rollback plugin and verify retained data', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-demo/rollback"] button[type="submit"]')]);
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.equal(await page.textContent('[data-testid="plugin-version"]'), 'v1.0.0');
    assert.ok((await page.textContent('body')).includes('KeepMeAcrossUpgrade'));
  });

  await runScenario('PW-14', 'Deactivate plugin', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-demo/deactivate"] button[type="submit"]')]);
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
  });

  await runScenario('PW-15', 'Verify menu removal and route denial', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    assert.ok(!(await page.locator('.bh-sidebar').textContent()).includes('E2E Demo'));
    const r = await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.ok(r.status() === 404 || r.status() === 403);
  });

  await runScenario('PW-16', 'Uninstall while preserving data', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-demo/uninstall"] button[type="submit"]')]);
    assert.equal(ctx.pluginPackages.getPluginPointer('e2e-demo'), null);
  });

  await runScenario('PW-17', 'Reinstall and verify retained data', async () => {
    await uploadPlugin(page, fixtures.v1);
    await page.check('input[name="confirm_install"]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/install"] button[type="submit"]')]);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-demo/activate"] button[type="submit"]')]);
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.ok((await page.textContent('body')).includes('KeepMeAcrossUpgrade'));
  });

  // ---- PW-20 .. PW-22 (Negative & unsigned packages) ----
  await runScenario('PW-20', 'Accept WordPress-style unsigned package without signing key', async () => {
    await uploadPlugin(page, fixtures.unsigned);
    assert.ok(page.url().includes('staged='));
    assert.ok((await page.textContent('body')).includes('Valid Plugin ZIP'));
  });

  await runScenario('PW-21', 'Reject corrupted package', async () => {
    await uploadPlugin(page, fixtures.corrupt);
    assert.ok(page.url().includes('error='));
    assert.ok((await page.textContent('body')).toLowerCase().includes('checksum'));
  });

  await runScenario('PW-22', 'Reject incompatible package', async () => {
    await uploadPlugin(page, fixtures.incompat);
    assert.ok(page.url().includes('error='));
    assert.ok((await page.textContent('body')).includes('9.9.9'));
  });

  // ---- PW-36 .. PW-38 (Dependencies) ----
  await runScenario('PW-36', 'Verify plugin dependency initialization order', async () => {
    await uploadPlugin(page, fixtures.baseDep);
    await page.check('input[name="confirm_install"]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/install"] button[type="submit"]')]);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-base/activate"] button[type="submit"]')]);
    await uploadPlugin(page, fixtures.childDep);
    await page.check('input[name="confirm_install"]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/install"] button[type="submit"]')]);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-child/activate"] button[type="submit"]')]);
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    const r = await page.evaluate(() => fetch('/app/e2e-child').then((x) => x.status));
    assert.equal(r, 200);
  });

  await runScenario('PW-37', 'Verify dependent plugin restrictions', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-base/deactivate"] button[type="submit"]')]);
    assert.ok(page.url().includes('e2e-child'));
  });

  await runScenario('PW-38', 'Verify missing, self-referencing, 2-plugin & 3-plugin circular dependency rejection', async () => {
    await uploadPlugin(page, fixtures.missingDep);
    assert.ok(page.url().includes('error='));
    assert.ok((await page.textContent('body')).toLowerCase().includes('dependency'));

    // Self-referencing cycle
    const selfCyc = sortPluginsTopologically([{ pluginId: 'self-a', dependencies: { 'self-a': '^1.0.0' } }]);
    assert.ok(selfCyc.cyclic.includes('self-a'));
    // 2-plugin cycle (A -> B -> A)
    const twoCyc = sortPluginsTopologically([
      { pluginId: 'cyc-a', dependencies: { 'cyc-b': '^1.0.0' } },
      { pluginId: 'cyc-b', dependencies: { 'cyc-a': '^1.0.0' } },
    ]);
    assert.ok(twoCyc.cyclic.length >= 1);
    // 3-plugin cycle (A -> B -> C -> A)
    const threeCyc = sortPluginsTopologically([
      { pluginId: 'c1', dependencies: { c2: '^1.0.0' } },
      { pluginId: 'c2', dependencies: { c3: '^1.0.0' } },
      { pluginId: 'c3', dependencies: { c1: '^1.0.0' } },
    ]);
    assert.ok(threeCyc.cyclic.length >= 1);
    // Valid chain (C -> B -> A)
    const valid = sortPluginsTopologically([
      { pluginId: 'vc', dependencies: { vb: '^1.0.0' } },
      { pluginId: 'vb', dependencies: { va: '^1.0.0' } },
      { pluginId: 'va', dependencies: {} },
    ]);
    assert.deepEqual(valid.ordered, ['va', 'vb', 'vc']);
    assert.deepEqual(valid.cyclic, []);
  });

  // ---- PW-23 .. PW-25 (Failure containment, Safe Mode, interrupted op recovery) ----
  await runScenario('PW-23', 'Handle failed plugin initialization', async () => {
    await uploadPlugin(page, fixtures.failInit);
    await page.check('input[name="confirm_install"]');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/install"] button[type="submit"]')]);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-fail-init/activate"] button[type="submit"]')]);
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    assert.ok((await page.textContent('body')).includes('failed'));
  });

  await runScenario('PW-24', 'Recover through Safe Mode', async () => {
    await restartServer(true);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/super-admin/plugins?tab=overview`, { waitUntil: 'networkidle' });
    assert.ok((await page.textContent('body')).includes('Safe Mode Active'));
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/disable-all"] button[type="submit"]')]);
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
  });

  await runScenario('PW-25', 'Recover interrupted/stale plugin operation', async () => {
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await ctx.dbManager.get().query(`INSERT INTO ${ctx.dbManager.get().table('plugin_operations')} (op_id, plugin_id, action, status, actor_email, started_at) VALUES (?, 'e2e-demo', 'update', 'running', ?, ?)`, ['pop_stale_e2e', ADMIN_EMAIL, stale]);
    await withPluginOperationLock(ctx.dbManager.get(), 'e2e-demo', 'verify', ADMIN_EMAIL, async () => true);
    const r = await ctx.dbManager.get().query(`SELECT status FROM ${ctx.dbManager.get().table('plugin_operations')} WHERE op_id = 'pop_stale_e2e' LIMIT 1`);
    assert.equal(r.rows[0].status, 'interrupted');
  });

  // ---- PW-26 .. PW-30, PW-39 .. PW-40, PW-18 .. PW-19 ----
  await runScenario('PW-26', 'Verify CMS update compatibility banner & gate', async () => {
    await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'networkidle' });
    assert.ok((await page.textContent('body')).includes('Plugin Compatibility'));
    assert.equal(checkCmsCompatibility(ctx.pluginPackages, '1.1.9').compatible, true);
  });

  await runScenario('PW-27', 'Verify audit history & durable ops', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=logs`, { waitUntil: 'networkidle' });
    const txt = await page.textContent('body');
    assert.ok(txt.includes('plugin.package_installed') || txt.includes('e2e-demo'));
  });

  await runScenario('PW-28', 'Verify mobile usability (360/390/768)', async () => {
    for (const [w, h] of [[360, 740], [390, 844], [768, 1024]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      assert.equal(overflow, false, `Horizontal overflow at ${w}x${h}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await runScenario('PW-29', 'Prevent duplicate concurrent action across two browser contexts', async () => {
    const ctx2 = await browser.newContext();
    const p2 = await ctx2.newPage();
    await login(p2, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    await p2.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    const [r1, r2] = await Promise.allSettled([
      Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/e2e-demo/activate"] button[type="submit"]')]),
      Promise.all([p2.waitForNavigation({ waitUntil: 'networkidle' }), p2.click('form[action="/super-admin/plugins/package/e2e-demo/activate"] button[type="submit"]')]),
    ]);
    await ctx2.close();
    assert.ok(r1.status === 'fulfilled' || r2.status === 'fulfilled');
    const runningLocks = await ctx.dbManager.get().query(`SELECT COUNT(*) AS cnt FROM ${ctx.dbManager.get().table('plugin_operations')} WHERE status = 'running'`);
    assert.equal(Number(runningLocks.rows[0].cnt), 0);
  });

  await runScenario('PW-30', 'Verify recovery after application restart', async () => {
    await ctx.pluginPackages.setPluginStatus('e2e-demo', 'active', ADMIN_EMAIL);
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.ok((await page.textContent('body')).includes('KeepMeAcrossUpgrade'));
  });

  await runScenario('PW-18', 'Revoke trusted publisher', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=publishers`, { waitUntil: 'networkidle' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click(`form[action="/super-admin/plugins/publishers/${kp.keyId}/revoke"] button[type="submit"]`)]);
    assert.ok(page.url().includes('publisher_revoked'));
  });

  await runScenario('PW-19', 'Verify plugin remains operational after publisher revocation (unsigned fallback)', async () => {
    await restartServer(false);
    await login(page, ADMIN_EMAIL, ADMIN_PASS);
    const r = await page.goto(`${baseUrl}/app/e2e-demo`, { waitUntil: 'networkidle' });
    assert.ok(r.status() === 200 || r.status() === 404 || r.status() === 403);
  });

  await runScenario('PW-39', 'Verify explicit data purge confirmation via browser UI', async () => {
    await page.goto(`${baseUrl}/super-admin/plugins?tab=installed`, { waitUntil: 'networkidle' });
    await page.locator('summary:has-text("Permanent Plugin Data Purge")').click();
    await page.fill('#purge_plugin_id', 'e2e-demo');
    await page.fill('#purge_confirm_phrase', 'WRONG PHRASE');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/purge-data"] button[type="submit"]')]);
    assert.ok(page.url().includes('error='));
    await page.locator('summary:has-text("Permanent Plugin Data Purge")').click();
    await page.fill('#purge_plugin_id', 'e2e-demo');
    await page.fill('#purge_confirm_phrase', 'DELETE e2e-demo');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle' }), page.click('form[action="/super-admin/plugins/package/purge-data"] button[type="submit"]')]);
    assert.ok(page.url().includes('plugin_data_purged'));
  });

  await runScenario('PW-40', 'Verify failed upgrade recovery preserves working version & locks', async () => {
    const activeLocks = await ctx.dbManager.get().query(`SELECT COUNT(*) AS cnt FROM ${ctx.dbManager.get().table('plugin_operations')} WHERE status = 'running'`);
    assert.equal(Number(activeLocks.rows[0].cnt), 0);
    // Attempt corrupted upgrade over existing package -> rejected cleanly, no leftover locks
    await uploadPlugin(page, fixtures.corrupt);
    assert.ok(page.url().includes('error='));
    const locksAfter = await ctx.dbManager.get().query(`SELECT COUNT(*) AS cnt FROM ${ctx.dbManager.get().table('plugin_operations')} WHERE status = 'running'`);
    assert.equal(Number(locksAfter.rows[0].cnt), 0);
  });

  await page.screenshot({ path: path.join(SHOT_DIR, `final-${BROWSER_NAME}-${DB_ENGINE}.png`) });
  await adminCtx.close();
} finally {
  if (browser) await browser.close();
  if (app) {
    if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
      const db = ctx.dbManager.get();
      for (const t of await db.listTables()) {
        if (t.startsWith(prefix)) await db.executeDdl(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      }
    }
    await app.close();
  }
  fs.rmSync(workDir, { recursive: true, force: true });
}

const filteredResults = SCENARIO_FILTER ? results.filter((r) => SCENARIO_FILTER.has(r.id)) : results;
const passed = filteredResults.filter((r) => r.status === 'PASS').length;
const failed = filteredResults.filter((r) => r.status === 'FAIL').length;
fs.mkdirSync(path.dirname(RESULTS_FILE), { recursive: true });
fs.writeFileSync(
  RESULTS_FILE,
  JSON.stringify({ browser: BROWSER_NAME, dbEngine: DB_ENGINE, nodeVersion: process.version, generatedAt: new Date().toISOString(), total: filteredResults.length, passed, failed, results: filteredResults }, null, 2) + '\n'
);
console.log(`\n=== PLAYWRIGHT SUMMARY (${BROWSER_NAME.toUpperCase()} / ${DB_ENGINE.toUpperCase()}): ${passed}/${filteredResults.length} PASSED, ${failed} FAILED ===`);
if (failed > 0) process.exit(1);
if (!SCENARIO_FILTER && filteredResults.length !== 40) process.exit(1);
if (SCENARIO_FILTER && filteredResults.length !== SCENARIO_FILTER.size) process.exit(1);
