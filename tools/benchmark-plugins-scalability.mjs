#!/usr/bin/env node
/**
 * Phase 4C Plugin Scalability Benchmark
 * Measures cold/warm plugin enumeration, full Ed25519 + SHA-256 verification,
 * topological sorting, CMS compatibility check, and heap/RSS deltas across
 * 0, 1, 10, and 25 installed signed compiled plugins.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ZipArchive } from 'archiver';
import { createAppPaths } from '../dist/src/core/paths.js';
import { SqliteAdapter } from '../dist/src/database/sqlite-adapter.js';
import { MigrationEngine } from '../dist/src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../dist/src/database/all-migrations.js';
import { PluginPackageService } from '../dist/src/enterprise/plugin-package-service.js';
import {
  checkCmsCompatibility,
  listInstalledPluginIds,
  reverifyAllInstalled,
  sortPluginsTopologically,
  readInstalledManifest,
} from '../dist/src/enterprise/plugin-hardening.js';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function createPluginZip(outPath, pluginId, keyId, privPem) {
  const manifest = JSON.stringify({
    schemaVersion: '1.0',
    pluginId,
    name: `Bench Plugin ${pluginId}`,
    version: '1.0.0',
    publisherId: 'bh-bench',
    description: 'Synthetic compiled plugin for Phase 4C scalability benchmark.',
    entryPoint: 'dist/index.js',
    minCmsVersion: '1.0.0',
    nodeVersion: '>=20.0.0',
    permissions: ['bench:read'],
    dependencies: {},
    requiresRestart: true,
    menus: [{ label: pluginId, path: `/app/${pluginId}`, scope: 'both' }],
  });
  const entry = `export async function register(sdk) { sdk.registerRoute('GET', '/app/${pluginId}', (req, reply) => reply.send({ ok: true })); }\n`;
  const checksums = JSON.stringify({ 'plugin.json': sha256(manifest), 'dist/index.js': sha256(entry) });
  const sig = crypto.sign(null, Buffer.from(checksums), privPem).toString('base64');
  const signature = JSON.stringify({ algorithm: 'ed25519', publisherId: 'bh-bench', keyId, signedAt: new Date().toISOString(), signatureBase64: sig });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(out);
    archive.append(manifest, { name: 'plugin.json' });
    archive.append(entry, { name: 'dist/index.js' });
    archive.append(checksums, { name: 'checksums.json' });
    archive.append(signature, { name: 'signature.json' });
    void archive.finalize();
  });
}

const counts = [0, 1, 10, 25, 50, 100];
const results = [];

for (const count of counts) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-bench-${count}-`));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    const paths = createAppPaths({ appRoot: workDir });
    const mig = new MigrationEngine(db, path.join(workDir, 'locks'));
    await mig.runUp(ALL_CMS_MIGRATIONS);
    const svc = new PluginPackageService(paths, () => db);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pub = await svc.trustPublisher({
      publisherId: 'bh-bench',
      displayName: 'Bench Publisher',
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      actorEmail: 'bench@baskethunt.local',
    });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    for (let i = 0; i < count; i++) {
      const pid = `bh-bench-${String(i).padStart(3, '0')}`;
      const z = path.join(workDir, `${pid}.zip`);
      await createPluginZip(z, pid, pub.key_id, privPem);
      const st = await svc.verifyAndStageZip(z);
      await svc.installStagedPackage({ stagedId: st.stagedId, actorEmail: 'bench@baskethunt.local' });
      await svc.setPluginStatus(pid, 'active', 'bench@baskethunt.local');
    }

    const tEnum0 = performance.now();
    const ids = listInstalledPluginIds(svc);
    const manifests = ids.map((id) => readInstalledManifest(svc, id)).filter(Boolean);
    const topo = sortPluginsTopologically(manifests.map((m) => ({ pluginId: m.pluginId, dependencies: m.dependencies })));
    const enumMs = Number((performance.now() - tEnum0).toFixed(2));

    const tCompat0 = performance.now();
    const compat = checkCmsCompatibility(svc, '1.1.9');
    const compatMs = Number((performance.now() - tCompat0).toFixed(2));

    const tVer0 = performance.now();
    const verified = await reverifyAllInstalled(svc, db);
    const verifyMs = Number((performance.now() - tVer0).toFixed(2));

    const mem = process.memoryUsage();
    results.push({
      installedPlugins: count,
      enumAndSortMs: enumMs,
      compatCheckMs: compatMs,
      fullVerifyAllMs: verifyMs,
      allVerifiedOk: verified.every((v) => v.ok),
      compatOk: compat.compatible,
      orderedCount: topo.ordered.length,
      rssMB: Number((mem.rss / 1024 / 1024).toFixed(2)),
      heapUsedMB: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
    });
  } finally {
    await db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

const outFile = path.resolve('docs/evidence/v1.1.9/phase-4d/scalability-benchmark.json');
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const report = {
  generatedAt: new Date().toISOString(),
  nodeVersion: process.version,
  platform: process.platform,
  arch: process.arch,
  driver: 'sqlite-in-memory',
  results,
};
fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.table(results);
console.log(`Saved ${outFile}`);
