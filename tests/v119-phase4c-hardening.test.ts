import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { createAppPaths } from '../src/core/paths.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MariaDbAdapter } from '../src/database/mariadb-adapter.js';
import type { DatabaseAdapter, DbConfig } from '../src/database/types.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { PluginPackageService } from '../src/enterprise/plugin-package-service.js';
import {
  assertPluginIdAllowed,
  checkCmsCompatibility,
  checkDependentsBlockingAction,
  checkPluginDependencies,
  computePermissionDiff,
  disableAllPlugins,
  isPluginEnabledForTenant,
  purgePluginData,
  removeTenantPluginAssignment,
  reverifyAllInstalled,
  sortPluginsTopologically,
  verifyInstalledPackage,
  withPluginOperationLock,
} from '../src/enterprise/plugin-hardening.js';

function parseMysqlUrl(rawUrl: string, prefix: string): DbConfig {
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

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function createSignedZip(params: {
  outPath: string;
  pluginId: string;
  version: string;
  publisherId: string;
  keyId: string;
  privateKeyPem: string;
  minCmsVersion?: string;
  maxCmsVersion?: string;
  permissions?: string[];
  dependencies?: Record<string, string>;
}): Promise<void> {
  const manifest = JSON.stringify(
    {
      schemaVersion: '1.0',
      pluginId: params.pluginId,
      name: `Plugin ${params.pluginId}`,
      version: params.version,
      publisherId: params.publisherId,
      description: 'Phase 4C hardened test plugin package.',
      entryPoint: 'dist/index.js',
      minCmsVersion: params.minCmsVersion || '1.0.0',
      ...(params.maxCmsVersion ? { maxCmsVersion: params.maxCmsVersion } : {}),
      nodeVersion: '>=20.0.0',
      permissions: params.permissions || ['test:read'],
      dependencies: params.dependencies || {},
      requiresRestart: true,
      menus: [{ label: 'Test', path: `/app/${params.pluginId}`, scope: 'both' }],
    },
    null,
    2
  );
  const entryJs = `export async function register(sdk) { sdk.registerRoute('GET', '/app/${params.pluginId}', (req, reply) => reply.send({ ok: true })); }\n`;
  const readme = `# ${params.pluginId} v${params.version}\n`;

  const checksums = JSON.stringify(
    {
      'plugin.json': sha256(manifest),
      'dist/index.js': sha256(entryJs),
      'README.md': sha256(readme),
    },
    null,
    2
  );
  const sig = crypto.sign(null, Buffer.from(checksums), params.privateKeyPem).toString('base64');
  const signature = JSON.stringify(
    { algorithm: 'ed25519', publisherId: params.publisherId, keyId: params.keyId, signedAt: new Date().toISOString(), signatureBase64: sig },
    null,
    2
  );

  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(params.outPath);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', () => resolve());
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    archive.append(manifest, { name: 'plugin.json' });
    archive.append(entryJs, { name: 'dist/index.js' });
    archive.append(readme, { name: 'README.md' });
    archive.append(checksums, { name: 'checksums.json' });
    archive.append(signature, { name: 'signature.json' });
    void archive.finalize();
  });
}

async function runPhase4CHardeningSuite(db: DatabaseAdapter, workDir: string): Promise<void> {
  const paths = createAppPaths({ appRoot: workDir });
  const migEngine = new MigrationEngine(db, path.join(workDir, 'locks'));
  await migEngine.runUp(ALL_CMS_MIGRATIONS);

  const svc = new PluginPackageService(paths, () => db);

  // 1. Reserved namespaces rejected
  assert.throws(() => assertPluginIdAllowed('super-admin'), /reserved/i);
  assert.throws(() => assertPluginIdAllowed('baskethunt-core'), /reserved/i);
  assert.doesNotThrow(() => assertPluginIdAllowed('bh-custom-app'));

  // 2. Permission diff calculation
  const diff = computePermissionDiff(['notes:read', 'notes:old'], ['notes:read', 'notes:write', 'notes:delete']);
  assert.deepEqual(diff.added, ['notes:write', 'notes:delete']);
  assert.deepEqual(diff.removed, ['notes:old']);
  assert.deepEqual(diff.unchanged, ['notes:read']);

  // 3. Trust ephemeral Ed25519 publisher
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pub = await svc.trustPublisher({
    publisherId: 'bh-test-pub',
    displayName: 'Test Publisher',
    publicKeyPem: pubPem,
    actorEmail: 'admin@baskethunt.local',
  });

  // 4. Install base plugin & dependent plugin
  const baseZip = path.join(workDir, 'base-1.0.0.zip');
  const depZip = path.join(workDir, 'dep-1.0.0.zip');
  await createSignedZip({
    outPath: baseZip,
    pluginId: 'bh-base-plugin',
    version: '1.0.0',
    publisherId: 'bh-test-pub',
    keyId: pub.key_id,
    privateKeyPem: privPem,
    minCmsVersion: '1.0.0',
    maxCmsVersion: '9.9.9',
  });
  await createSignedZip({
    outPath: depZip,
    pluginId: 'bh-dep-plugin',
    version: '1.0.0',
    publisherId: 'bh-test-pub',
    keyId: pub.key_id,
    privateKeyPem: privPem,
    dependencies: { 'bh-base-plugin': '^1.0.0' },
  });

  const sBase = await svc.verifyAndStageZip(baseZip);
  await svc.installStagedPackage({ stagedId: sBase.stagedId, actorEmail: 'admin@baskethunt.local' });
  await svc.setPluginStatus('bh-base-plugin', 'active', 'admin@baskethunt.local');

  const sDep = await svc.verifyAndStageZip(depZip);
  assert.equal(checkPluginDependencies(svc, sDep.manifest).ok, true);
  await svc.installStagedPackage({ stagedId: sDep.stagedId, actorEmail: 'admin@baskethunt.local' });
  await svc.setPluginStatus('bh-dep-plugin', 'active', 'admin@baskethunt.local');

  // 5. Topological sort & cycle detection
  const topo = sortPluginsTopologically([
    { pluginId: 'bh-dep-plugin', dependencies: { 'bh-base-plugin': '^1.0.0' } },
    { pluginId: 'bh-base-plugin', dependencies: {} },
  ]);
  assert.deepEqual(topo.ordered, ['bh-base-plugin', 'bh-dep-plugin']);
  assert.deepEqual(topo.cyclic, []);

  const cyclic = sortPluginsTopologically([
    { pluginId: 'alpha', dependencies: { beta: '^1.0.0' } },
    { pluginId: 'beta', dependencies: { alpha: '^1.0.0' } },
  ]);
  assert.ok(cyclic.cyclic.length > 0, 'Expected cycle detection');

  // 6. Active dependents block deactivating/uninstalling base
  const blockers = checkDependentsBlockingAction(svc, 'bh-base-plugin');
  assert.ok(blockers.some((b) => b.includes('bh-dep-plugin')));

  // 7. CMS version compatibility check
  assert.equal(checkCmsCompatibility(svc, '1.1.9').compatible, true);
  assert.equal(checkCmsCompatibility(svc, '10.0.0').compatible, false);

  // 8. Complete installed-package verification catches tampering on NON-entry file & unlisted file
  const okCheck = await verifyInstalledPackage(svc, db, 'bh-base-plugin');
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.fileCount, 3);

  const releaseDir = path.join(svc.getStoragePaths().installedDir, 'bh-base-plugin', 'releases', '1.0.0');
  const injectedFile = path.join(releaseDir, 'evil.js');
  fs.writeFileSync(injectedFile, '// injected\n');
  const unlistedCheck = await verifyInstalledPackage(svc, db, 'bh-base-plugin');
  assert.equal(unlistedCheck.ok, false);
  assert.match(unlistedCheck.error || '', /unlisted file/i);
  fs.unlinkSync(injectedFile);

  const readmePath = path.join(releaseDir, 'README.md');
  const origReadme = fs.readFileSync(readmePath, 'utf8');
  fs.writeFileSync(readmePath, 'TAMPERED');
  const tamperCheck = await verifyInstalledPackage(svc, db, 'bh-base-plugin');
  assert.equal(tamperCheck.ok, false);
  assert.match(tamperCheck.error || '', /checksum mismatch/i);
  fs.writeFileSync(readmePath, origReadme);

  const allReverified = await reverifyAllInstalled(svc, db);
  assert.equal(allReverified.every((r) => r.ok), true);

  // 9. Durable operation lock prevents concurrent duplicate operations
  await assert.rejects(
    async () => {
      await withPluginOperationLock(db, 'bh-base-plugin', 'update', 'a@b.local', async () => {
        await withPluginOperationLock(db, 'bh-base-plugin', 'uninstall', 'a@b.local', async () => {});
      });
    },
    /already running/i
  );

  // 10. Tenant assignment enable/disable/remove isolation
  await svc.assignPluginToTenant({ tenantId: 'tn_a', pluginId: 'bh-base-plugin', enabled: true, actorEmail: 'admin@baskethunt.local' });
  await svc.assignPluginToTenant({ tenantId: 'tn_b', pluginId: 'bh-base-plugin', enabled: false, actorEmail: 'admin@baskethunt.local' });
  assert.equal(await isPluginEnabledForTenant(db, 'tn_a', 'bh-base-plugin'), true);
  assert.equal(await isPluginEnabledForTenant(db, 'tn_b', 'bh-base-plugin'), false);
  await removeTenantPluginAssignment(db, 'tn_b', 'bh-base-plugin');
  assert.equal(await isPluginEnabledForTenant(db, 'tn_b', 'bh-base-plugin'), true);

  // 11. Safe Mode disableAllPlugins
  const disabled = await disableAllPlugins(svc, 'admin@baskethunt.local');
  assert.ok(disabled.includes('bh-base-plugin') && disabled.includes('bh-dep-plugin'));

  // 12. Explicit data purge requires exact phrase
  const plgTbl = db.table('plg_bh_base_plugin_notes');
  await db.executeDdl(
    db.driver === 'mariadb'
      ? `CREATE TABLE IF NOT EXISTS \`${plgTbl}\` (id INT AUTO_INCREMENT PRIMARY KEY, note VARCHAR(50))`
      : `CREATE TABLE IF NOT EXISTS "${plgTbl}" (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT)`
  );
  await assert.rejects(() => purgePluginData(db, 'bh-base-plugin', 'WRONG', 'admin@baskethunt.local'), /mismatch/i);
  const purged = await purgePluginData(db, 'bh-base-plugin', 'DELETE bh-base-plugin', 'admin@baskethunt.local');
  assert.ok(purged.droppedTables.includes(plgTbl));
}

test('Phase 4C Plugin Hardening (SQLite): full integrity, deps, locks, tenant isolation, Safe Mode & purge', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-phase4c-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    await runPhase4CHardeningSuite(db, workDir);
  } finally {
    await db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

for (const [label, envVar] of [
  ['MariaDB', 'TEST_MARIADB_URL'],
  ['MySQL', 'TEST_MYSQL_URL'],
] as const) {
  const url = process.env[envVar];
  test(
    `Phase 4C Plugin Hardening (Live ${label}): full integrity, deps, locks, tenant isolation, Safe Mode & purge`,
    { skip: !url ? `${envVar} not set in this environment` : false },
    async () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-p4c-${label.toLowerCase()}-`));
      const prefix = `bhq${String(Date.now()).slice(-5)}_`;
      const db = new MariaDbAdapter(parseMysqlUrl(url!, prefix));
      try {
        await runPhase4CHardeningSuite(db, workDir);
      } finally {
        const tables = await db.listTables();
        for (const t of tables) {
          if (t.startsWith(prefix)) {
            await db.executeDdl(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
          }
        }
        await db.close();
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  );
}
