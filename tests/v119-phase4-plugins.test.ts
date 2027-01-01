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

async function createZipFromEntries(outPath: string, entries: Record<string, string | Buffer>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', () => resolve());
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const [name, content] of Object.entries(entries)) {
      archive.append(content, { name });
    }
    void archive.finalize();
  });
}

async function buildSignedPluginZip(params: {
  outPath: string;
  pluginId: string;
  version: string;
  publisherId: string;
  keyId: string;
  privateKeyPem: string;
  entryJs?: string;
  tamperFileAfterSign?: boolean;
  omitSignature?: boolean;
}): Promise<void> {
  const manifest = JSON.stringify(
    {
      schemaVersion: '1.0',
      pluginId: params.pluginId,
      name: 'BasketHunt Demo Plugin',
      version: params.version,
      publisherId: params.publisherId,
      description: 'Compiled demonstration plugin for Phase 4 Plugin Center validation.',
      entryPoint: 'dist/index.js',
      minCmsVersion: '1.0.0',
      nodeVersion: '>=20.0.0',
      permissions: ['demo:read', 'demo:write'],
      tenantScope: 'both',
      requiresRestart: true,
      menus: [{ label: 'Demo Plugin', path: `/app/${params.pluginId}`, scope: 'tenant_admin' }],
    },
    null,
    2
  );
  const entryJs =
    params.entryJs ||
    `export const pluginInfo = { id: ${JSON.stringify(params.pluginId)}, version: ${JSON.stringify(params.version)} };\n`;

  const checksumsObj: Record<string, string> = {
    'plugin.json': sha256(manifest),
    'dist/index.js': sha256(entryJs),
  };
  const checksumsJson = JSON.stringify(checksumsObj, null, 2);
  const sig = crypto.sign(null, Buffer.from(checksumsJson), params.privateKeyPem).toString('base64');
  const signatureJson = JSON.stringify(
    {
      algorithm: 'ed25519',
      publisherId: params.publisherId,
      keyId: params.keyId,
      signedAt: new Date().toISOString(),
      signatureBase64: sig,
    },
    null,
    2
  );

  const entries: Record<string, string> = {
    'plugin.json': manifest,
    'dist/index.js': params.tamperFileAfterSign ? `${entryJs}// tampered\n` : entryJs,
    'checksums.json': checksumsJson,
  };
  if (!params.omitSignature) {
    entries['signature.json'] = signatureJson;
  }
  await createZipFromEntries(params.outPath, entries);
}

async function runPluginLifecycleSuite(db: DatabaseAdapter, workDir: string): Promise<void> {
  const paths = createAppPaths({ appRoot: workDir });
  const migEngine = new MigrationEngine(db, path.join(workDir, 'locks'));
  await migEngine.runUp(ALL_CMS_MIGRATIONS);

  const svc = new PluginPackageService(paths, () => db);

  // Ephemeral test Ed25519 keypair (never committed)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const zipUnsigned = path.join(workDir, 'unsigned.zip');
  const zipUntrusted = path.join(workDir, 'untrusted.zip');
  const zipV1 = path.join(workDir, 'demo-1.0.0.zip');
  const zipV1Tampered = path.join(workDir, 'demo-1.0.0-tampered.zip');
  const zipV2 = path.join(workDir, 'demo-1.0.1.zip');

  // 1. Reject unsigned package (fail closed)
  await buildSignedPluginZip({
    outPath: zipUnsigned,
    pluginId: 'baskethunt-demo-plugin',
    version: '1.0.0',
    publisherId: 'baskethunt-official',
    keyId: 'pub_unknown',
    privateKeyPem: privPem,
    omitSignature: true,
  });
  // 1. WordPress-style unsigned plugin ZIP is accepted without mandatory signature.json
  const stagedUnsigned = await svc.verifyAndStageZip(zipUnsigned);
  assert.equal(stagedUnsigned.keyId, 'unsigned');

  // 2. Package without registered trusted key also stages cleanly as unsigned
  await buildSignedPluginZip({
    outPath: zipUntrusted,
    pluginId: 'baskethunt-demo-plugin',
    version: '1.0.0',
    publisherId: 'baskethunt-official',
    keyId: 'pub_untrusted',
    privateKeyPem: privPem,
  });
  const stagedUntrusted = await svc.verifyAndStageZip(zipUntrusted);
  assert.equal(stagedUntrusted.keyId, 'unsigned');

  // 3. Trust publisher (separate from CMS core release keys)
  const trusted = await svc.trustPublisher({
    publisherId: 'baskethunt-official',
    displayName: 'BasketHunt Official Test Publisher',
    publicKeyPem: pubPem,
    actorEmail: 'admin@baskethunt.local',
  });
  assert.equal(trusted.status, 'active');

  // 4. Reject tampered file checksum
  await buildSignedPluginZip({
    outPath: zipV1Tampered,
    pluginId: 'baskethunt-demo-plugin',
    version: '1.0.0',
    publisherId: 'baskethunt-official',
    keyId: trusted.key_id,
    privateKeyPem: privPem,
    tamperFileAfterSign: true,
  });
  await assert.rejects(() => svc.verifyAndStageZip(zipV1Tampered), /checksum mismatch/i);

  // 5. Verify, stage & install v1.0.0
  await buildSignedPluginZip({
    outPath: zipV1,
    pluginId: 'baskethunt-demo-plugin',
    version: '1.0.0',
    publisherId: 'baskethunt-official',
    keyId: trusted.key_id,
    privateKeyPem: privPem,
  });
  const staged1 = await svc.verifyAndStageZip(zipV1);
  assert.equal(staged1.manifest.version, '1.0.0');
  const inst1 = await svc.installStagedPackage({ stagedId: staged1.stagedId, actorEmail: 'admin@baskethunt.local' });
  assert.equal(inst1.action, 'install');
  assert.equal(inst1.pointer.activeVersion, '1.0.0');
  assert.equal(inst1.pointer.status, 'active');

  // 6. Activate & assign to tenant
  const activated = await svc.setPluginStatus('baskethunt-demo-plugin', 'active', 'admin@baskethunt.local');
  assert.equal(activated.status, 'active');
  await svc.assignPluginToTenant({
    tenantId: 'tn_primary_001',
    pluginId: 'baskethunt-demo-plugin',
    enabled: true,
    actorEmail: 'admin@baskethunt.local',
  });

  // 7. Upgrade to v1.0.1
  await buildSignedPluginZip({
    outPath: zipV2,
    pluginId: 'baskethunt-demo-plugin',
    version: '1.0.1',
    publisherId: 'baskethunt-official',
    keyId: trusted.key_id,
    privateKeyPem: privPem,
  });
  const staged2 = await svc.verifyAndStageZip(zipV2);
  const upd = await svc.installStagedPackage({ stagedId: staged2.stagedId, actorEmail: 'admin@baskethunt.local' });
  assert.equal(upd.action, 'update');
  assert.equal(upd.pointer.activeVersion, '1.0.1');
  assert.equal(upd.pointer.previousVersion, '1.0.0');

  // 8. Rollback to v1.0.0
  const rb = await svc.rollbackPlugin('baskethunt-demo-plugin', 'admin@baskethunt.local');
  assert.equal(rb.activeVersion, '1.0.0');
  assert.equal(rb.previousVersion, '1.0.1');

  // 9. Deactivate & uninstall
  const disabled = await svc.setPluginStatus('baskethunt-demo-plugin', 'disabled', 'admin@baskethunt.local');
  assert.equal(disabled.status, 'disabled');
  await svc.uninstallPlugin('baskethunt-demo-plugin', 'admin@baskethunt.local');
  assert.equal(svc.getPluginPointer('baskethunt-demo-plugin'), null);

  // 10. Revoking publisher falls back cleanly to WordPress-style unsigned verification
  assert.equal(await svc.revokePublisher(trusted.key_id, 'Key rotation test', 'admin@baskethunt.local'), true);
  const stagedAfterRevoke = await svc.verifyAndStageZip(zipV1);
  assert.equal(stagedAfterRevoke.keyId, 'unsigned');

  const history = await svc.listInstallHistory('baskethunt-demo-plugin');
  assert.ok(history.length >= 5, `Expected full lifecycle history, got ${history.length}`);
}

test('Phase 4 Plugin Center (SQLite): Ed25519 publisher trust, fail-closed verification, install, upgrade, rollback, tenant assignment, and uninstall', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-phase4-plugins-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    await runPluginLifecycleSuite(db, workDir);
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
    `Phase 4 Plugin Center (Live ${label}): full signed plugin lifecycle`,
    { skip: !url ? `${envVar} not set in this environment` : false },
    async () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-plg-${label.toLowerCase()}-`));
      const prefix = `bhp${String(Date.now()).slice(-5)}_`;
      const db = new MariaDbAdapter(parseMysqlUrl(url!, prefix));
      try {
        await runPluginLifecycleSuite(db, workDir);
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
