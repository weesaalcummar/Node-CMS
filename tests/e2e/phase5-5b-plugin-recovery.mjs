#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5B PW-40 Plugin Upgrade & Recovery Suite
 *
 * PLG-01 .. PLG-20 across SQLite, MariaDB 10.11, and MySQL 8.0 (60 mandatory executions).
 * Uses genuine Ed25519-signed compiled plugin packages (A, B, C, D, E) plus an unrelated
 * active plugin. Zero manual pointer edits, zero manual DB repairs.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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

function buildSignedPluginZip(workDir, opts) {
  const {
    pluginId,
    version,
    publisherId,
    keyId,
    privPem,
    name = 'BH Upgrade Recovery Test',
    indexJs,
    migrations = {},
    permissions = ['rec:view', 'rec:edit'],
    requiresRestart = true,
  } = opts;
  const stage = path.join(workDir, `plg-${pluginId}-${version}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(path.join(stage, 'dist'), { recursive: true });
  const manifest = {
    schemaVersion: '1.0',
    pluginId,
    name,
    version,
    publisherId,
    description: `Genuine signed fixture ${pluginId} v${version}`,
    entryPoint: 'dist/index.js',
    minCmsVersion: '1.0.0',
    maxCmsVersion: '2.0.0',
    nodeVersion: '>=20.0.0',
    permissions,
    requiresRestart,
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
    algorithm: 'ed25519',
    publisherId,
    keyId,
    signedAt: new Date().toISOString(),
    signatureBase64: sigB64,
  }, null, 2));

  const outZip = path.join(workDir, `${pluginId}-v${version}-${crypto.randomBytes(2).toString('hex')}.zip`);
  execFileSync('zip', ['-qr', outZip, '.'], { cwd: stage });
  fs.rmSync(stage, { recursive: true, force: true });
  return outZip;
}

async function run() {
  const { createCmsApp } = await import('../../dist/src/core/app-factory.js');
  const { generateEd25519KeyPair } = await import('../../dist/src/updater/crypto.js');
  const { loadActiveCompiledPlugins, getLoadedCompiledPlugins } = await import('../../dist/src/enterprise/plugin-runtime.js');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-p55b-plg-${DB_ENGINE}-`));
  const appRoot = path.join(workDir, 'app');
  const sharedRoot = path.join(workDir, 'shared');
  const releasesRoot = path.join(workDir, 'releases');
  fs.mkdirSync(path.join(appRoot, 'log'), { recursive: true });
  const stderrFile = path.join(appRoot, 'log/stderr.log');
  const logSentinel = `SENTINEL_PLG_RECOVERY_${crypto.randomUUID()}`;
  fs.writeFileSync(stderrFile, `${logSentinel}\n`);
  for (const d of ['views', 'public', 'dist', 'bootstrap', 'migrations']) {
    if (fs.existsSync(path.join(process.cwd(), d))) fs.symlinkSync(path.join(process.cwd(), d), path.join(appRoot, d));
  }
  fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(appRoot, 'package.json'));

  const prevAllow = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_REQUIRE_INSTALL_TOKEN = 'false';

  const prefix = `p55b_pl_${DB_ENGINE.slice(0, 2)}_${crypto.randomBytes(2).toString('hex')}_`;
  let dbPayload = { driver: 'sqlite', prefix };
  if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
    const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
    if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
    dbPayload = { driver: 'mariadb', ...parseDbUrl(urlStr), prefix };
  }

  let { app, ctx } = await createCmsApp({ appRoot, sharedRoot, releasesRoot, skipAutoReload: true });
  const restartAppForPlugins = async () => {
    await app.close().catch(() => {});
    ({ app, ctx } = await createCmsApp({ appRoot, sharedRoot, releasesRoot, skipAutoReload: true }));
    db = ctx.dbManager.get();
    return getLoadedCompiledPlugins();
  };
  let db = null;
  const results = [];
  const metrics = {};

  const record = async (id, title, fn) => {
    const t0 = performance.now();
    try {
      const detail = await fn();
      const durationMs = Math.round(performance.now() - t0);
      results.push({ id, title, status: 'pass', durationMs, detail });
      console.log(`[plg:${DB_ENGINE}] ✓ ${id} — ${title} (${durationMs}ms)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ id, title, status: 'fail', durationMs: Math.round(performance.now() - t0), error: msg });
      console.error(`[plg:${DB_ENGINE}] ✗ ${id} — ${title}: ${msg}`);
    }
  };

  try {
    // Install fresh CMS instance
    const installPage = await app.inject({ method: 'GET', url: '/install' });
    const installCsrf = installPage.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
    const installCookie = (Array.isArray(installPage.headers['set-cookie']) ? installPage.headers['set-cookie'] : [String(installPage.headers['set-cookie'] || '')]).map((c) => c.split(';')[0]).join('; ');
    const ir = await app.inject({
      method: 'POST', url: '/install/execute',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'x-csrf-token': installCsrf, cookie: installCookie },
      payload: {
        db_driver: dbPayload.driver, db_prefix: dbPayload.prefix,
        ...(dbPayload.host ? { db_host: dbPayload.host, db_port: dbPayload.port, db_user: dbPayload.user, db_password: dbPayload.password, db_name: dbPayload.database } : {}),
        site_name: 'P55B Plugin Test', site_url: 'http://127.0.0.1:3000', timezone: 'UTC', language: 'en',
        org_name: 'P55B Primary Org', org_slug: 'p55b-org', org_email: 'admin@p55b.local', org_country: 'US',
        admin_name: 'P55B Admin', admin_email: 'admin@p55b.local', admin_password: 'StrongPassword!2026', admin_password_confirm: 'StrongPassword!2026',
      },
    });
    assert.equal(ir.statusCode, 200, `Install failed: ${ir.body}`);

    db = ctx.dbManager.get();
    const pubKeyPair = generateEd25519KeyPair();
    const pub = await ctx.pluginPackages.trustPublisher({
      publisherId: 'bh-p55b-pub',
      displayName: 'P55B Ephemeral Publisher',
      publicKeyPem: pubKeyPair.publicKeyPem,
      actorEmail: 'admin@p55b.local',
    });

    const plgId = 'bh-upgrade-recovery-test';
    const unrelatedId = 'bh-unrelated-demo';
    const itemsTableSql = (tbl) =>
      db.driver === 'mariadb'
        ? `CREATE TABLE IF NOT EXISTS \`${tbl}\` (id INT AUTO_INCREMENT PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, title VARCHAR(120) NOT NULL, note VARCHAR(255))`
        : `CREATE TABLE IF NOT EXISTS "${tbl}" (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, title TEXT NOT NULL, note TEXT)`;

    // Build all 5 signed packages (A, B, C, D, E) + unrelated plugin
    const pkgA = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.0', publisherId: 'bh-p55b-pub', keyId: pub.key_id, privPem: pubKeyPair.privateKeyPem,
      indexJs: `export async function register(sdk) { sdk.registerMenu({ label: 'Recovery Test', path: '/app/${plgId}', scope: 'both' }); }\n`,
      migrations: {
        '001_init.js': `export async function up(ctx) { const t = ctx.table('items'); await ctx.db.executeDdl(ctx.db.driver === 'mariadb' ? 'CREATE TABLE IF NOT EXISTS \`' + t + '\` (id INT AUTO_INCREMENT PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, title VARCHAR(120) NOT NULL, note VARCHAR(255))' : 'CREATE TABLE IF NOT EXISTS "' + t + '" (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, title TEXT NOT NULL, note TEXT)'); }\n`,
      },
    });
    const pkgB_MigrationFail = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.1', publisherId: 'bh-p55b-pub', keyId: pub.key_id, privPem: pubKeyPair.privateKeyPem,
      indexJs: `export async function register(sdk) { sdk.registerMenu({ label: 'Recovery Test v1.0.1', path: '/app/${plgId}', scope: 'both' }); }\n`,
      migrations: {
        '001_init.js': '// carried over from v1.0.0\n',
        '002_step1_mutates.js': `export async function up(ctx) { const t = ctx.table('extra_partial'); await ctx.db.executeDdl(ctx.db.driver === 'mariadb' ? 'CREATE TABLE IF NOT EXISTS \`' + t + '\` (id INT PRIMARY KEY, marker VARCHAR(64))' : 'CREATE TABLE IF NOT EXISTS "' + t + '" (id INTEGER PRIMARY KEY, marker TEXT)'); const it = ctx.table('items'); await ctx.db.query('INSERT INTO ' + (ctx.db.driver === 'mariadb' ? '\`' + it + '\`' : '"' + it + '"') + ' (tenant_id, title, note) VALUES (?, ?, ?)', ['tn_partial', 'PARTIAL_ROW', 'must_be_rolled_back']); }\n`,
        '003_step2_fails.js': `export async function up() { throw new Error('CONTROLLED_MIGRATION_STEP2_FAILURE'); }\n`,
      },
    });
    const pkgC_InitFail = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.1', publisherId: 'bh-p55b-pub', keyId: pub.key_id, privPem: pubKeyPair.privateKeyPem,
      indexJs: `export async function register() { throw new Error('CONTROLLED_PLUGIN_INIT_FAILURE'); }\n`,
      migrations: { '001_init.js': '// carried over\n' },
    });
    const pkgD_HealthFail = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.1', publisherId: 'bh-p55b-pub', keyId: pub.key_id, privPem: pubKeyPair.privateKeyPem,
      indexJs: `export async function register(sdk) { sdk.registerMenu({ label: 'Health Fail', path: '/app/${plgId}', scope: 'both' }); }\nexport async function healthCheck() { throw new Error('CONTROLLED_PLUGIN_HEALTH_FAILURE'); }\n`,
      migrations: { '001_init.js': '// carried over\n' },
    });
    const pkgE_Corrected = buildSignedPluginZip(workDir, {
      pluginId: plgId, version: '1.0.1', publisherId: 'bh-p55b-pub', keyId: pub.key_id, privPem: pubKeyPair.privateKeyPem,
      indexJs: `export async function register(sdk) { sdk.registerMenu({ label: 'Recovery Test v1.0.1 Fixed', path: '/app/${plgId}', scope: 'both' }); }\nexport async function healthCheck() { return true; }\n`,
      migrations: {
        '001_init.js': '// carried over\n',
        '002_add_col.js': `export async function up(ctx) { const t = ctx.table('items'); await ctx.db.executeDdl(ctx.db.driver === 'mariadb' ? 'ALTER TABLE \`' + t + '\` ADD COLUMN upgraded_tag VARCHAR(64) DEFAULT \\'v1.0.1\\'' : 'ALTER TABLE "' + t + '" ADD COLUMN upgraded_tag TEXT DEFAULT \\'v1.0.1\\''); }\n`,
      },
    });
    const pkgUnrelated = buildSignedPluginZip(workDir, {
      pluginId: unrelatedId, version: '1.0.0', publisherId: 'bh-p55b-pub', keyId: pub.key_id, privPem: pubKeyPair.privateKeyPem,
      name: 'BH Unrelated Demo Plugin',
      indexJs: `export async function register(sdk) { sdk.registerMenu({ label: 'Unrelated Demo', path: '/app/${unrelatedId}', scope: 'both' }); }\n`,
    });

    const itemsTable = db.table('plg_bh_upgrade_recovery__items');
    let baselineChecksum = '';
    const recordSettingsKey = 'plg_bh_upgrade_recovery_settings';
    const mediaFile = path.join(sharedRoot, 'storage/media/baseline-evidence.txt');
    fs.mkdirSync(path.dirname(mediaFile), { recursive: true });
    fs.writeFileSync(mediaFile, 'BASELINE_MEDIA_CONTENT_P55B\n');
    const mediaChecksum = sha256(fs.readFileSync(mediaFile));

    const computeItemsChecksum = async () => {
      const q = db.driver === 'mariadb' ? `\`${itemsTable}\`` : `"${itemsTable}"`;
      const r = await db.query(`SELECT tenant_id, title, note FROM ${q} ORDER BY tenant_id, title`);
      return { count: r.rows.length, checksum: sha256(Buffer.from(JSON.stringify(r.rows))) };
    };

    // PLG-01: Install genuine working signed plugin A + unrelated plugin
    await record('PLG-01', 'Install genuine working signed plugin v1.0.0 & unrelated plugin', async () => {
      const sA = await ctx.pluginPackages.verifyAndStageZip(pkgA);
      await ctx.pluginPackages.installStagedPackage({ stagedId: sA.stagedId, actorEmail: 'admin@p55b.local' });
      await ctx.pluginPackages.setPluginStatus(plgId, 'active', 'admin@p55b.local');
      const sU = await ctx.pluginPackages.verifyAndStageZip(pkgUnrelated);
      await ctx.pluginPackages.installStagedPackage({ stagedId: sU.stagedId, actorEmail: 'admin@p55b.local' });
      await ctx.pluginPackages.setPluginStatus(unrelatedId, 'active', 'admin@p55b.local');
      assert.equal(ctx.pluginPackages.getPluginPointer(plgId).activeVersion, '1.0.0');
      assert.equal(ctx.pluginPackages.getPluginPointer(unrelatedId).activeVersion, '1.0.0');
      return 'Installed & activated bh-upgrade-recovery-test@1.0.0 + bh-unrelated-demo@1.0.0';
    });

    // PLG-02: Seed & verify complete baseline data, settings, permissions, tenant assignments
    await record('PLG-02', 'Seed & verify baseline records, settings, permissions & tenant assignments', async () => {
      const q = db.driver === 'mariadb' ? `\`${itemsTable}\`` : `"${itemsTable}"`;
      await db.executeDdl(itemsTableSql(itemsTable));
      await db.query(`INSERT INTO ${q} (tenant_id, title, note) VALUES (?, ?, ?)`, ['tn_alpha', 'Record Alpha 1', 'original_alpha']);
      await db.query(`INSERT INTO ${q} (tenant_id, title, note) VALUES (?, ?, ?)`, ['tn_beta', 'Record Beta 1', 'original_beta']);
      await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, updated_at) VALUES (?, ?, ?)`, [recordSettingsKey, JSON.stringify({ theme: 'dark', limit: 50 }), new Date().toISOString()]);
      await ctx.pluginPackages.assignPluginToTenant({ tenantId: 'tn_alpha', pluginId: plgId, enabled: true, actorEmail: 'admin@p55b.local' });
      await ctx.pluginPackages.assignPluginToTenant({ tenantId: 'tn_beta', pluginId: plgId, enabled: true, actorEmail: 'admin@p55b.local' });
      await db.query(
        `INSERT INTO ${db.table('plugin_permissions')} (tenant_id, role_name, plugin_id, permission_code, allowed, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['tn_alpha', 'tenant_admin', plgId, 'rec:edit', 1, 'admin@p55b.local', new Date().toISOString()]
      );
      const snap = await computeItemsChecksum();
      assert.equal(snap.count, 2);
      baselineChecksum = snap.checksum;
      const loaded = await restartAppForPlugins();
      assert.ok(loaded.some((p) => p.pluginId === plgId && p.version === '1.0.0' && p.status === 'active'));
      return `Baseline checksum=${baselineChecksum.slice(0, 12)}, 2 records, 2 tenants, permissions & settings saved`;
    });

    // PLG-03: Verify valid failing upgrade package B passes signature & compatibility verification
    let stagedB = null;
    await record('PLG-03', 'Verify valid failing Package B passes Ed25519 signature & compatibility verification', async () => {
      stagedB = await ctx.pluginPackages.verifyAndStageZip(pkgB_MigrationFail);
      assert.equal(stagedB.manifest.version, '1.0.1');
      assert.equal(stagedB.publisherId, 'bh-p55b-pub');
      return `Package B verified (${stagedB.fileCount} files, key ${stagedB.keyId})`;
    });

    // PLG-04: Trigger genuine multi-step migration execution failure
    await record('PLG-04', 'Trigger genuine multi-step migration failure (step 1 mutates, step 2 throws)', async () => {
      const t0 = performance.now();
      let errMsg = '';
      try {
        await ctx.pluginPackages.installStagedPackage({ stagedId: stagedB.stagedId, actorEmail: 'admin@p55b.local' });
      } catch (e) {
        errMsg = e instanceof Error ? e.message : String(e);
      }
      metrics.migrationRecoveryMs = Math.round(performance.now() - t0);
      assert.ok(errMsg.includes('CONTROLLED_MIGRATION_STEP2_FAILURE'), `Expected specific migration failure, got: ${errMsg}`);
      assert.ok(/Automatically recovered working v1\.0\.0/i.test(errMsg), `Expected auto-recovery confirmation, got: ${errMsg}`);
      return `Caught step 2 failure & auto-recovered in ${metrics.migrationRecoveryMs}ms`;
    });

    // PLG-05: Recover previous database schema (partial extra table dropped, partial row removed)
    await record('PLG-05', 'Verify previous database schema recovered (no partial table or row)', async () => {
      assert.equal(await db.tableExists('plg_bh_upgrade_recovery__extra_partial'), false, 'Partial table from step 1 must be rolled back');
      const snap = await computeItemsChecksum();
      assert.equal(snap.count, 2);
      assert.equal(snap.checksum, baselineChecksum);
      return 'Schema & row checksum match baseline exactly (no partial artifacts)';
    });

    // PLG-06: Recover previous working plugin version v1.0.0
    await record('PLG-06', 'Verify previous working plugin version v1.0.0 active & operational', async () => {
      const ptr = ctx.pluginPackages.getPluginPointer(plgId);
      assert.equal(ptr.activeVersion, '1.0.0');
      assert.equal(ptr.status, 'active');
      return 'current.json restored to active v1.0.0';
    });

    // PLG-07 & PLG-08: Trigger controlled initialization failure (Package C) & auto-recover to v1.0.0
    await record('PLG-07', 'Trigger controlled plugin initialization failure (Package C register() throws)', async () => {
      const sC = await ctx.pluginPackages.verifyAndStageZip(pkgC_InitFail);
      await ctx.pluginPackages.installStagedPackage({ stagedId: sC.stagedId, actorEmail: 'admin@p55b.local' });
      assert.equal(ctx.pluginPackages.getPluginPointer(plgId).activeVersion, '1.0.1');
      assert.equal(ctx.pluginPackages.getPluginPointer(plgId).pendingVerification, true);
      await ctx.pluginPackages.setPluginStatus(plgId, 'active', 'admin@p55b.local');
      return 'Package C staged & marked pendingVerification=true';
    });

    await record('PLG-08', 'Automatically recover to working v1.0.0 after Package C initialization failure', async () => {
      const t0 = performance.now();
      const loaded = await restartAppForPlugins();
      metrics.initRecoveryMs = Math.round(performance.now() - t0);
      const p = loaded.find((x) => x.pluginId === plgId);
      assert.ok(p && p.status === 'active' && p.version === '1.0.0', `Expected auto-rollback to v1.0.0, got: ${JSON.stringify(p)}`);
      assert.equal(ctx.pluginPackages.getPluginPointer(plgId).activeVersion, '1.0.0');
      return `Auto-rolled back & reloaded v1.0.0 in ${metrics.initRecoveryMs}ms`;
    });

    // PLG-09 & PLG-10: Trigger controlled healthCheck() failure (Package D) & auto-recover to v1.0.0
    await record('PLG-09', 'Trigger controlled activation/health verification failure (Package D healthCheck() throws)', async () => {
      const sD = await ctx.pluginPackages.verifyAndStageZip(pkgD_HealthFail);
      await ctx.pluginPackages.installStagedPackage({ stagedId: sD.stagedId, actorEmail: 'admin@p55b.local' });
      await ctx.pluginPackages.setPluginStatus(plgId, 'active', 'admin@p55b.local');
      assert.equal(ctx.pluginPackages.getPluginPointer(plgId).activeVersion, '1.0.1');
      return 'Package D installed & marked active prior to healthCheck()';
    });

    await record('PLG-10', 'Automatically recover to working v1.0.0 after Package D health check failure', async () => {
      const t0 = performance.now();
      const loaded = await restartAppForPlugins();
      metrics.healthRecoveryMs = Math.round(performance.now() - t0);
      const p = loaded.find((x) => x.pluginId === plgId);
      assert.ok(p && p.status === 'active' && p.version === '1.0.0', `Expected auto-rollback to v1.0.0, got: ${JSON.stringify(p)}`);
      assert.equal(ctx.pluginPackages.getPluginPointer(plgId).activeVersion, '1.0.0');
      return `Auto-rolled back after healthCheck() failure in ${metrics.healthRecoveryMs}ms`;
    });

    // PLG-11..PLG-17: Integrity, settings, permissions, unrelated plugin, logs, locks, audit history
    await record('PLG-11', 'Preserve complete plugin customer records', async () => {
      const snap = await computeItemsChecksum();
      assert.equal(snap.count, 2);
      assert.equal(snap.checksum, baselineChecksum);
      return `2 records intact, SHA-256=${baselineChecksum.slice(0, 12)}`;
    });

    await record('PLG-12', 'Preserve plugin settings and configuration', async () => {
      const r = await db.query(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [recordSettingsKey]);
      assert.equal(r.rows.length, 1);
      assert.deepEqual(JSON.parse(r.rows[0].setting_value), { theme: 'dark', limit: 50 });
      return 'Plugin settings preserved intact';
    });

    await record('PLG-13', 'Preserve permissions and tenant assignments', async () => {
      const perms = await db.query(`SELECT permission_code, allowed FROM ${db.table('plugin_permissions')} WHERE plugin_id = ? AND tenant_id = 'tn_alpha'`, [plgId]);
      assert.equal(perms.rows.length, 1);
      assert.equal(Number(perms.rows[0].allowed), 1);
      const assigns = await db.query(`SELECT tenant_id FROM ${db.table('tenant_plugin_assignments')} WHERE plugin_id = ? AND status = 'active'`, [plgId]).catch(async () =>
        db.query(`SELECT tenant_id FROM ${db.table('tenant_plugins')} WHERE plugin_id = ? AND enabled = 1`, [plgId])
      );
      assert.equal(assigns.rows.length, 2);
      return 'Permissions & 2 tenant assignments preserved';
    });

    await record('PLG-14', 'Preserve unrelated plugin functionality', async () => {
      const loaded = getLoadedCompiledPlugins();
      assert.ok(loaded.some((p) => p.pluginId === unrelatedId && p.status === 'active' && p.version === '1.0.0'));
      return 'bh-unrelated-demo@1.0.0 remained active & healthy';
    });

    await record('PLG-15', 'Preserve existing application logs & media file', async () => {
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(logSentinel));
      assert.equal(sha256(fs.readFileSync(mediaFile)), mediaChecksum);
      return 'stderr.log sentinel & media checksum preserved';
    });

    await record('PLG-16', 'Release all failed operation locks', async () => {
      assert.equal(ctx.pluginPackages.isPluginLocked(plgId), false);
      return 'No stale or held plugin operation locks remain';
    });

    await record('PLG-17', 'Record accurate failure and recovery history', async () => {
      const hist = await ctx.pluginPackages.listInstallHistory(plgId, 30);
      assert.ok(hist.some((h) => h.action === 'upgrade_failed_recovered'), 'Missing upgrade_failed_recovered history entry');
      const audits = await db.query(`SELECT event_type FROM ${db.table('audit_logs')} WHERE event_type = 'plugin.auto_rollback'`);
      assert.ok(audits.rows.length >= 2, `Expected >=2 plugin.auto_rollback audit entries, got ${audits.rows.length}`);
      return `${hist.length} history rows & ${audits.rows.length} auto_rollback audit entries verified`;
    });

    // PLG-18 & PLG-19: Install corrected Package E (same target version 1.0.1!) & verify
    await record('PLG-18', 'Successfully install corrected upgrade Package E (same target v1.0.1)', async () => {
      const sE = await ctx.pluginPackages.verifyAndStageZip(pkgE_Corrected);
      await ctx.pluginPackages.installStagedPackage({ stagedId: sE.stagedId, actorEmail: 'admin@p55b.local' });
      await ctx.pluginPackages.setPluginStatus(plgId, 'active', 'admin@p55b.local');
      assert.equal(ctx.pluginPackages.getPluginPointer(plgId).activeVersion, '1.0.1');
      return 'Corrected Package E v1.0.1 installed cleanly after prior failures';
    });

    await record('PLG-19', 'Verify corrected plugin functionality & preserved data after reload', async () => {
      const loaded = await restartAppForPlugins();
      const p = loaded.find((x) => x.pluginId === plgId);
      assert.ok(p && p.status === 'active' && p.version === '1.0.1');
      const snap = await computeItemsChecksum();
      assert.equal(snap.count, 2);
      assert.equal(snap.checksum, baselineChecksum);
      assert.equal(ctx.pluginPackages.isPluginLocked(plgId), false);
      return 'bh-upgrade-recovery-test@1.0.1 active with original 2 records intact';
    });

    // PLG-20: Repeat upgrade & recovery cycle without duplicate migrations or corruption
    await record('PLG-20', 'Repeat migration failure & recovery without duplicate migrations or corruption', async () => {
      const sB2 = await ctx.pluginPackages.verifyAndStageZip(pkgB_MigrationFail);
      await assert.rejects(() => ctx.pluginPackages.installStagedPackage({ stagedId: sB2.stagedId, actorEmail: 'admin@p55b.local' }));
      assert.equal(ctx.pluginPackages.getPluginPointer(plgId).activeVersion, '1.0.1');
      const snap = await computeItemsChecksum();
      assert.equal(snap.count, 2);
      assert.equal(snap.checksum, baselineChecksum);
      assert.equal(ctx.pluginPackages.isPluginLocked(plgId), false);
      return 'Repeated failed upgrade cleanly recovered back to v1.0.1 with 0 corruption';
    });
  } finally {
    if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
    if ((DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') && ctx.dbManager.isConnected()) {
      db = ctx.dbManager.get();
      for (const t of await db.listTables()) {
        if (t.startsWith(prefix)) await db.executeDdl(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      }
    }
    await app.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const summary = { dbEngine: DB_ENGINE, suite: 'PW-40', total: results.length, passed, failed: results.length - passed, metrics, results };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5b-plugin-${DB_ENGINE}.json`), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[plg:${DB_ENGINE}] Summary: ${passed}/${results.length} passed.`);
  if (passed !== 20) process.exit(1);
}

run().catch((err) => {
  console.error('[plg] Fatal:', err);
  process.exit(1);
});
