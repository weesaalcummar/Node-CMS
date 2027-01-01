import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { createAppPaths } from '../src/core/paths.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { PluginPackageService } from '../src/enterprise/plugin-package-service.js';
import { checkCmsCompatibility } from '../src/enterprise/plugin-hardening.js';
import { CMS_VERSION } from '../src/core/constants.js';

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('Phase 5 Readiness: CMS update compatibility gate blocks incompatible installed plugins and preserves compatible ones', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p5-compat-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    const paths = createAppPaths({ appRoot: workDir });
    const mig = new MigrationEngine(db, path.join(workDir, 'locks'));
    await mig.runUp(ALL_CMS_MIGRATIONS);
    const svc = new PluginPackageService(paths, () => db);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pub = await svc.trustPublisher({
      publisherId: 'bh-p5-pub',
      displayName: 'Phase 5 Publisher',
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      actorEmail: 'admin@baskethunt.local',
    });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const makeZip = async (pluginId: string, maxCmsVersion: string) => {
      const z = path.join(workDir, `${pluginId}.zip`);
      const mf = JSON.stringify({
        schemaVersion: '1.0',
        pluginId,
        name: `Plugin ${pluginId}`,
        version: '1.0.0',
        publisherId: 'bh-p5-pub',
        description: 'Phase 5 compatibility fixture.',
        entryPoint: 'dist/index.js',
        minCmsVersion: '1.0.0',
        maxCmsVersion,
        nodeVersion: '>=20.0.0',
        permissions: ['demo:read'],
      });
      const js = `export async function register() {}\n`;
      const cs = JSON.stringify({ 'plugin.json': sha256(mf), 'dist/index.js': sha256(js) });
      const sig = JSON.stringify({
        algorithm: 'ed25519',
        publisherId: 'bh-p5-pub',
        keyId: pub.key_id,
        signedAt: new Date().toISOString(),
        signatureBase64: crypto.sign(null, Buffer.from(cs), privPem).toString('base64'),
      });
      await new Promise<void>((resolve, reject) => {
        const out = fs.createWriteStream(z);
        const arc = new ZipArchive({ zlib: { level: 6 } });
        out.on('close', () => resolve());
        arc.on('error', reject);
        arc.pipe(out);
        arc.append(mf, { name: 'plugin.json' });
        arc.append(js, { name: 'dist/index.js' });
        arc.append(cs, { name: 'checksums.json' });
        arc.append(sig, { name: 'signature.json' });
        void arc.finalize();
      });
      return z;
    };

    const z1 = await makeZip('bh-compat-only', CMS_VERSION);
    const st1 = await svc.verifyAndStageZip(z1);
    await svc.installStagedPackage({ stagedId: st1.stagedId, actorEmail: 'admin@baskethunt.local' });

    assert.equal(CMS_VERSION, JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).version);
    assert.equal(checkCmsCompatibility(svc, CMS_VERSION).compatible, true);
    const blocked = checkCmsCompatibility(svc, '9.9.9');
    assert.equal(blocked.compatible, false);
    assert.equal(blocked.incompatible.length, 1);
    assert.equal(blocked.incompatible[0]!.pluginId, 'bh-compat-only');
  } finally {
    await db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
