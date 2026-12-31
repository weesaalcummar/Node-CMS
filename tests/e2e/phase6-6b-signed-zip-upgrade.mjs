#!/usr/bin/env node
/**
 * Phase 6.6B Task 2 — Genuine Signed Manual ZIP Upgrade from Untouched v1.1.9 (92c313a)
 * via Real Chromium Playwright
 *
 * Uses temporary isolated Ed25519 signing keys (deleted in finally).
 * Never substitutes direct service calls for browser actions.
 *
 * Flow exercised strictly through Chromium UI:
 *   1. Boot untouched v1.1.9 commit 92c313a with real `node app.cjs` + supervisor
 *   2. Super Admin login
 *   3. Register temporary public key via /super-admin/settings/update-security
 *   4. Upload signed v1.1.10 candidate ZIP via /super-admin/updates
 *   5. Verify signature validation & compatibility preview
 *   6. Install & activate (automatic backup + genuine restart)
 *   7. Assert changed bootInstanceId, running version 1.1.10, fresh login,
 *      customer data, settings, media file, and stderr.log preservation
 *   8. Rollback to v1.1.9 via UI modal -> assert changed bootInstanceId & 1.1.9
 *   9. Re-upgrade to v1.1.10 via UI -> assert changed bootInstanceId & 1.1.10
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const repoRoot = process.cwd();
const outFile = path.resolve('docs/evidence/v1.1.10/phase-6-6b/signed-zip-upgrade-results.json');
const require = createRequire(import.meta.url);
const { chromium } = require('/tmp/pw-runner/node_modules/playwright-core');

const V119_SHA = '92c313af501bbb4301d50ce276f83b7d17943bff';
const STDERR_SENTINEL = '[bh-test-sentinel] preexisting v1.1.9 stderr entry preserved\n';

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function getHealth(port) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
}

async function waitForHealth(port, { prevBootId = null, expectVersion = null, timeoutMs = 45000 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const { status, data } = await getHealth(port);
      if (status === 200 && data?.ok !== false) {
        const bootId = data?.liveness?.bootInstanceId || data?.bootInstanceId || null;
        const ver = data?.version || data?.liveness?.version || null;
        const bootChanged = !prevBootId || (bootId && bootId !== prevBootId);
        const verOk = !expectVersion || ver === expectVersion;
        if (bootChanged && verOk) return data;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for healthy server (prevBootId=${prevBootId}, expectVersion=${expectVersion})`);
}

async function buildV1110CandidateZip(tmpDir, privKeyPem) {
  const stageSrc = path.join(tmpDir, 'candidate-release');
  fs.mkdirSync(stageSrc, { recursive: true });
  // Copy compiled runtime from current worktree
  for (const item of ['dist', 'app.cjs', 'ecosystem.config.cjs', 'bootstrap', 'package.json', 'package-lock.json', 'release-metadata.json', 'VERSION', 'BUILD-INFO.json']) {
    const src = path.join(repoRoot, item);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(stageSrc, item), { recursive: true });
    }
  }
  // Stamp candidate version 1.1.10 ONLY in the disposable candidate copy (never in repo)
  const pkgPath = path.join(stageSrc, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.version = '1.1.10';
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  fs.writeFileSync(path.join(stageSrc, 'VERSION'), '1.1.10\n');
  const metaPath = path.join(stageSrc, 'release-metadata.json');
  const meta = fs.existsSync(metaPath)
    ? JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    : { minCompatibleVersion: '1.1.4', cumulativeUpgradeSupported: true, restartRequired: true, migrationRequired: false };
  meta.version = '1.1.10';
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  const biPath = path.join(stageSrc, 'BUILD-INFO.json');
  if (fs.existsSync(biPath)) {
    const bi = JSON.parse(fs.readFileSync(biPath, 'utf8'));
    bi.version = '1.1.10';
    fs.writeFileSync(biPath, JSON.stringify(bi, null, 2) + '\n');
  }
  const constJsPath = path.join(stageSrc, 'dist', 'src', 'core', 'constants.js');
  if (fs.existsSync(constJsPath)) {
    const rawConst = fs.readFileSync(constJsPath, 'utf8');
    fs.writeFileSync(constJsPath, rawConst.replace(/export const CMS_VERSION = '[^']+';/, "export const CMS_VERSION = '1.1.10';"));
  }

  const outZip = path.join(tmpDir, 'baskethunt-cms-1.1.10-test-signed.zip');
  // Use tsx to invoke buildSignedUpdatePackage cleanly
  const buildScript = `
    import { buildSignedUpdatePackage } from ${JSON.stringify(path.join(repoRoot, 'tools/update-builder.ts'))};
    (async () => {
      const res = await buildSignedUpdatePackage({
        version: '1.1.10',
        minimumVersion: '1.1.4',
        maximumVersion: '1.1.9',
        description: 'Phase 6.6B disposable signed v1.1.10 test candidate',
        releaseDir: ${JSON.stringify(stageSrc)},
        changelogText: '# v1.1.10 Disposable Validation Candidate\\n',
        outputZip: ${JSON.stringify(outZip)},
        privateKeyPem: ${JSON.stringify(privKeyPem)},
        supportedDrivers: ['mariadb', 'sqlite'],
        requiresRestart: true,
      });
      console.log(JSON.stringify({ ok: true, fileCount: res.fileCount }));
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  execFileSync(path.join(repoRoot, 'node_modules', '.bin', 'tsx'), ['-e', buildScript], { stdio: 'inherit' });
  assert.equal(fs.existsSync(outZip), true, 'Signed v1.1.10 ZIP must be created');
  return outZip;
}

async function loginViaChromium(page, baseUrl, email, password) {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[name="email"]', email);
  await page.fill('input[name="password"]', password);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.click('button[type="submit"]'),
  ]);
  assert.ok(!page.url().includes('/login'), `Expected redirect away from /login, got ${page.url()}`);
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p66b-zip-'));
  const appDir = path.join(tmpDir, 'cms-v119');
  const keyDir = path.join(tmpDir, 'tmp-keys');
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let serverProc = null;
  let browser = null;
  const steps = [];
  const record = (name, ok, detail = {}) => {
    steps.push({ name, status: ok ? 'VERIFIED' : 'FAILED', ...detail });
    console.log(`[signed-zip] ${ok ? 'PASS' : 'FAIL'} ${name}`, Object.keys(detail).length ? JSON.stringify(detail) : '');
    if (!ok) throw new Error(`Step failed: ${name}`);
  };

  try {
    // 1. Extract untouched v1.1.9 commit 92c313a
    fs.mkdirSync(appDir, { recursive: true });
    execFileSync('git', ['archive', V119_SHA], { cwd: repoRoot, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
    execFileSync('sh', ['-c', `git archive ${V119_SHA} | tar -x -C ${JSON.stringify(appDir)}`], { cwd: repoRoot, stdio: 'inherit' });
    // Replace Linux x64 sharp/node_modules with local macOS arm64 node_modules ONLY for local execution
    fs.rmSync(path.join(appDir, 'node_modules'), { recursive: true, force: true });
    fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(appDir, 'node_modules'));
    fs.mkdirSync(path.join(appDir, 'log'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'log', 'stderr.log'), STDERR_SENTINEL);
    record('extract_untouched_v119_92c313a', fs.existsSync(path.join(appDir, 'app.cjs')), { sha: V119_SHA });

    // 2. Generate temporary isolated Ed25519 keypair outside repo
    fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const signedZip = await buildV1110CandidateZip(tmpDir, privPem);
    record('build_signed_v1110_zip', fs.existsSync(signedZip), { sizeBytes: fs.statSync(signedZip).size });

    // 3. Seed disposable v1.1.9 SQLite DB + customer data + media file
    const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
    const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
    const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
    const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
    const { hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));
    const { ConfigStore } = await import(path.join(repoRoot, 'dist/src/config/config-store.js'));
    const { createAppPaths } = await import(path.join(repoRoot, 'dist/src/core/paths.js'));
    const { PRODUCT_ID } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));

    const paths = createAppPaths({ appRoot: appDir, releaseDir: appDir });
    fs.mkdirSync(path.join(paths.sharedRoot, 'data'), { recursive: true });
    fs.mkdirSync(path.join(paths.sharedRoot, 'media'), { recursive: true });
    fs.mkdirSync(paths.configDir, { recursive: true });
    fs.mkdirSync(paths.logsDir, { recursive: true });
    fs.writeFileSync(path.join(paths.sharedRoot, 'media', 'customer-logo.txt'), 'customer-media-v119-intact');
    fs.writeFileSync(path.join(paths.logsDir, 'stderr.log'), STDERR_SENTINEL);

    const dbPath = path.join(paths.sharedRoot, 'data', 'v119-zip.sqlite');
    const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
    await new MigrationEngine(db, paths.updateStateDir).runUp(ALL_CMS_MIGRATIONS);
    await seedEnterpriseBaseline(db, 'Upgrade Test CMS');
    const now = new Date().toISOString();
    const pwHash = await hashPassword('UpgradePass!2026');
    await db.query(
      `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
      ['owner@baskethunt.local', 'Upgrade Owner', pwHash, now, now]
    );
    await db.query(
      `INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, contact_email, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      ['tn_cust_zip_01', 'Customer Preserve Corp', 'customer-preserve-corp', 'cust@preserve.local', now, now]
    );
    await db.close();

    new ConfigStore(paths).save({
      product: PRODUCT_ID,
      installed: true,
      installedAt: now,
      installationId: 'p66b-zip-test',
      version: '1.1.9',
      siteName: 'Upgrade Test CMS',
      siteUrl: baseUrl,
      adminPath: '/super-admin',
      timezone: 'UTC',
      language: 'en',
      backupRetentionCount: 5,
      logLevel: 'error',
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath },
    });

    // 4. Launch untouched v1.1.9 via real node app.cjs
    const env = {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      COOKIE_SECURE: 'false',
      NODE_ENV: 'production',
      BH_SHARED_ROOT: paths.sharedRoot,
    };
    delete env.BH_RELEASE_DIR;
    serverProc = spawn(process.execPath, [path.join(appDir, 'app.cjs')], { cwd: appDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let srvOut = '';
    let srvErr = '';
    serverProc.stdout.on('data', (c) => { srvOut += c.toString('utf8').slice(-4000); });
    serverProc.stderr.on('data', (c) => { srvErr += c.toString('utf8').slice(-4000); });
    const h0 = await waitForHealth(port, { expectVersion: '1.1.9' });
    const bootV119 = h0.liveness?.bootInstanceId || null;
    record('boot_untouched_v119', Boolean(bootV119), { version: h0.version, bootInstanceId: bootV119 });

    // 5. Launch real Chromium Playwright
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    await loginViaChromium(page, baseUrl, 'owner@baskethunt.local', 'UpgradePass!2026');
    record('chromium_super_admin_login', true);

    // 6. Register temporary public key via /super-admin/settings/update-security UI
    page.on('console', (m) => { if (m.type() === 'error') console.error('[browser-console]', m.text()); });
    page.on('response', (r) => { if (r.status() >= 400 && !r.url().includes('favicon')) console.error('[browser-http]', r.status(), r.url()); });
    await page.goto(`${baseUrl}/super-admin/settings/update-security`, { waitUntil: 'networkidle' });
    await page.fill('#key_name', 'Temp Phase 6.6B Test Key');
    await page.fill('#public_key', pubPem);
    await page.waitForTimeout(200);
    await page.click('button:has-text("Validate Key")');
    await page.waitForFunction(() => {
      const txt = document.body.innerText || '';
      return txt.includes('Key Validated') || txt.includes('SHA-256 Fingerprint') || document.querySelector('.bh-alert-error:not([style*="none"])');
    }, { timeout: 10000 }).catch(() => {});
    const valErr = await page.locator('.bh-alert-error').first().textContent().catch(() => '');
    if (valErr && valErr.trim() && !(await page.textContent('body'))?.includes('Ed25519')) {
      console.error('[signed-zip] validationError:', valErr.trim());
    }
    await page.fill('#add_confirm_password', 'UpgradePass!2026');
    await page.check('input[name="confirm_trust"]');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      page.click('button:has-text("Save and Activate")'),
    ]);
    const secBody = await page.textContent('body');
    assert.ok(/Temp Phase 6\.6B Test Key/i.test(secBody || ''), `Trusted key must appear as active after saving. URL=${page.url()}`);
    record('chromium_register_trusted_public_key', true);

    // 7. Upload signed v1.1.10 ZIP via /super-admin/updates UI
    await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'domcontentloaded' });
    await page.setInputFiles('input[type="file"][name="package"]', signedZip);
    await page.click('form[hx-post="/super-admin/updates/upload"] button[type="submit"]');
    await page.waitForSelector('#update-stage-area section', { timeout: 30000 });
    const stageText = (await page.locator('#update-stage-area').textContent()) || '';
    if (!/1\.1\.10/.test(stageText)) {
      throw new Error(`Upload preview failed or missing 1.1.10: ${stageText.trim().slice(0, 400)}`);
    }
    assert.ok(/signature|verified|valid/i.test(stageText), `Upload preview must confirm signature verification: ${stageText.trim().slice(0, 300)}`);
    record('chromium_upload_and_verify_signed_zip', true);

    // Check stderr.log sentinel preserved before activation
    assert.ok(fs.readFileSync(path.join(paths.logsDir, 'stderr.log'), 'utf8').includes(STDERR_SENTINEL));
    assert.equal(fs.readFileSync(path.join(paths.sharedRoot, 'media', 'customer-logo.txt'), 'utf8'), 'customer-media-v119-intact');
    record('pre_activation_preservation', true);

    // 8. Install signed v1.1.10 update via staged-package form inside #update-stage-area
    const installForm = page.locator('#update-stage-area form[hx-post="/super-admin/updates/install"]');
    assert.equal(await installForm.count(), 1, `Expected install form inside #update-stage-area. Stage text: ${stageText.trim().slice(0, 300)}`);
    await installForm.locator('input[name="confirm_install"]').check();
    await installForm.locator('input[name="confirm_password"]').fill('UpgradePass!2026');
    await installForm.locator('button[type="submit"]').click();
    await page.waitForTimeout(1500);
    const afterClickText = ((await page.locator('#update-stage-area').textContent().catch(() => '')) || '').trim().replace(/\s+/g, ' ').slice(0, 300);
    console.log('[signed-zip] after install click:', afterClickText);
    const h1 = await waitForHealth(port, { prevBootId: bootV119, expectVersion: '1.1.10', timeoutMs: 60000 }).catch((e) => {
      console.error('[signed-zip] server stdout tail:', srvOut.slice(-1000));
      console.error('[signed-zip] server stderr tail:', srvErr.slice(-1000));
      throw e;
    });
    record('chromium_install_and_restart_v1110', true, { version: h1.version, bootInstanceId: h1.liveness?.bootInstanceId || null, bootChanged: h1.liveness?.bootInstanceId !== bootV119 });

    // 9. Fresh login (clear cookies to prove real fresh auth) + verify customer data, media, and stderr.log
    await ctx.clearCookies();
    await loginViaChromium(page, baseUrl, 'owner@baskethunt.local', 'UpgradePass!2026');
    await page.goto(`${baseUrl}/super-admin/tenants`, { waitUntil: 'domcontentloaded' });
    assert.ok((await page.textContent('body'))?.includes('Customer Preserve Corp'), 'Customer tenant must survive upgrade');
    assert.ok(fs.readFileSync(path.join(paths.logsDir, 'stderr.log'), 'utf8').includes(STDERR_SENTINEL), 'stderr.log sentinel must survive upgrade');
    assert.equal(fs.readFileSync(path.join(paths.sharedRoot, 'media', 'customer-logo.txt'), 'utf8'), 'customer-media-v119-intact', 'Media file must survive upgrade');
    record('post_upgrade_data_media_stderr_preserved', true);

    // 10. Verify rollback to v1.1.9 via UI modal (open "Update History & Rollback" tab first)
    await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'networkidle' });
    await page.click('button:has-text("Update History & Rollback")');
    await page.waitForSelector('table button:has-text("Restore")', { state: 'visible', timeout: 10000 });
    const rollbackBtn = page.locator('table button:has-text("Restore")').first();
    await rollbackBtn.click();
    await page.waitForSelector('form[action="/super-admin/updates/rollback"] input[name="confirm_password"]', { state: 'visible', timeout: 10000 });
    await page.fill('form[action="/super-admin/updates/rollback"] input[name="confirm_password"]', 'UpgradePass!2026');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
      page.click('form[action="/super-admin/updates/rollback"] button[type="submit"]'),
    ]);
    const h2 = await waitForHealth(port, { prevBootId: h1.liveness?.bootInstanceId, expectVersion: '1.1.9', timeoutMs: 60000 });
    record('chromium_rollback_to_v119', true, { version: h2.version, bootInstanceId: h2.liveness?.bootInstanceId || null, bootChanged: h2.liveness?.bootInstanceId !== h1.liveness?.bootInstanceId });
    await ctx.clearCookies();
    await loginViaChromium(page, baseUrl, 'owner@baskethunt.local', 'UpgradePass!2026');
    await page.goto(`${baseUrl}/super-admin/tenants`, { waitUntil: 'domcontentloaded' });
    assert.ok((await page.textContent('body'))?.includes('Customer Preserve Corp'));
    assert.ok(fs.readFileSync(path.join(paths.logsDir, 'stderr.log'), 'utf8').includes(STDERR_SENTINEL));
    record('post_rollback_data_stderr_preserved', true);

    // 11. Re-upgrade to v1.1.10 via UI (proves repeatable upgrade after rollback)
    await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'domcontentloaded' });
    await page.setInputFiles('input[type="file"][name="package"]', signedZip);
    await page.click('form[hx-post="/super-admin/updates/upload"] button[type="submit"]');
    await page.waitForSelector('#update-stage-area form[hx-post="/super-admin/updates/install"]', { timeout: 30000 });
    const reInstallForm = page.locator('#update-stage-area form[hx-post="/super-admin/updates/install"]');
    await reInstallForm.locator('input[name="confirm_install"]').check();
    await reInstallForm.locator('input[name="confirm_password"]').fill('UpgradePass!2026');
    await reInstallForm.locator('button[type="submit"]').click();
    const h3 = await waitForHealth(port, { prevBootId: h2.liveness?.bootInstanceId, expectVersion: '1.1.10', timeoutMs: 60000 });
    record('chromium_reupgrade_to_v1110', true, { version: h3.version, bootInstanceId: h3.liveness?.bootInstanceId || null, bootChanged: h3.liveness?.bootInstanceId !== h2.liveness?.bootInstanceId });

    const report = { generatedAt: new Date().toISOString(), status: 'VERIFIED', steps };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');
  } catch (err) {
    const report = { generatedAt: new Date().toISOString(), status: 'FAILED', error: err instanceof Error ? err.message : String(err), steps };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');
    console.error('[signed-zip] ERROR:', err);
    process.exit(1);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (serverProc) {
      try { serverProc.kill('SIGTERM'); } catch {}
      await new Promise((r) => setTimeout(r, 400));
      try { serverProc.kill('SIGKILL'); } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
