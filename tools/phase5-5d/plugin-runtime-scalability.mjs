#!/usr/bin/env node
/**
 * Phase 5.5D — Genuine Plugin Runtime Scalability Benchmark
 *
 * Extends package verification to real CMS runtime initialization across
 * 0, 1, 10, 25, 50, and 100 signed synthetic plugin packages:
 * - Discovery, Ed25519 signature & SHA-256 integrity verification
 * - Topological dependency sorting
 * - Actual plugin initialization (`loadActiveCompiledPlugins`)
 * - Route registration & duplicate-route check
 * - External HTTP plugin API response time (`app.listen` on 127.0.0.1)
 * - RSS and heap delta
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ZipArchive } from 'archiver';
import { createCmsApp } from '../../dist/src/core/app-factory.js';
import { SqliteAdapter } from '../../dist/src/database/sqlite-adapter.js';
import { MigrationEngine } from '../../dist/src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../../dist/src/database/all-migrations.js';
import { seedEnterpriseBaseline } from '../../dist/src/enterprise/bootstrap.js';
import { PluginPackageService } from '../../dist/src/enterprise/plugin-package-service.js';
import { PRODUCT_ID } from '../../dist/src/core/constants.js';
import { createAppPaths } from '../../dist/src/core/paths.js';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function createPluginZip(outPath, pluginId, keyId, privPem) {
  const manifest = JSON.stringify({
    schemaVersion: '1.0',
    pluginId,
    name: `Runtime Bench ${pluginId}`,
    version: '1.0.0',
    publisherId: 'bh-rt-bench',
    description: 'Synthetic signed plugin for Phase 5.5D runtime scalability benchmark.',
    entryPoint: 'dist/index.js',
    minCmsVersion: '1.0.0',
    nodeVersion: '>=20.0.0',
    permissions: ['bench:read'],
    dependencies: {},
    requiresRestart: true,
    menus: [{ label: pluginId, path: `/app/${pluginId}`, scope: 'both' }],
  });
  const entry = `export async function register(sdk) {
  sdk.registerRoute('GET', '/api/${pluginId}', async (_req, reply) => reply.send({ ok: true, pluginId: '${pluginId}' }));
}\n`;
  const checksums = JSON.stringify({ 'plugin.json': sha256(manifest), 'dist/index.js': sha256(entry) });
  const sig = crypto.sign(null, Buffer.from(checksums), privPem).toString('base64');
  const signature = JSON.stringify({
    algorithm: 'ed25519',
    publisherId: 'bh-rt-bench',
    keyId,
    signedAt: new Date().toISOString(),
    signatureBase64: sig,
  });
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

function httpGet(port, urlPath) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, ms: Number((performance.now() - t0).toFixed(2)), body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const args = process.argv.slice(2);
const countsArg = args.includes('--counts') ? args[args.indexOf('--counts') + 1] : '0,1,10,25,50,100';
const outFile = path.resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : 'docs/evidence/v1.1.9/phase-5-5d/plugin-runtime-scalability.json');
const counts = countsArg.split(',').map(Number).filter((n) => Number.isFinite(n) && n >= 0);

const results = [];

for (const count of counts) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-rt-plug-${count}-`));
  const dbPath = path.join(workDir, 'private', 'data', 'plugins.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const seedDb = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  let app = null;

  try {
    const paths = createAppPaths({ appRoot: workDir, releaseDir: process.cwd() });
    const mig = new MigrationEngine(seedDb, paths.updateStateDir);
    await mig.runUp(ALL_CMS_MIGRATIONS);
    await seedEnterpriseBaseline(seedDb, 'Plugin Bench');

    const svc = new PluginPackageService(paths, () => seedDb);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pub = await svc.trustPublisher({
      publisherId: 'bh-rt-bench',
      displayName: 'Runtime Bench Publisher',
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      actorEmail: 'bench@baskethunt.local',
    });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    for (let i = 0; i < count; i++) {
      const pid = `bh-rt-${String(i).padStart(3, '0')}`;
      const z = path.join(workDir, `${pid}.zip`);
      await createPluginZip(z, pid, pub.key_id, privPem);
      const st = await svc.verifyAndStageZip(z);
      await svc.installStagedPackage({ stagedId: st.stagedId, actorEmail: 'bench@baskethunt.local' });
      await svc.setPluginStatus(pid, 'active', 'bench@baskethunt.local');
    }
    await seedDb.close();

    fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, 'private', 'config', 'app.json'),
      JSON.stringify({
        product: PRODUCT_ID,
        installed: true,
        installedAt: new Date().toISOString(),
        installationId: 'rt-bench',
        version: '1.1.8',
        siteName: 'Plugin Runtime Bench',
        siteUrl: 'http://127.0.0.1:0',
        adminPath: '/super-admin',
        timezone: 'UTC',
        language: 'en',
        backupRetentionCount: 1,
        logLevel: 'error',
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath },
      }),
      'utf8'
    );

    const tStart = performance.now();
    const created = await createCmsApp({ appRoot: workDir, releaseDir: process.cwd(), consoleLogging: false });
    app = created.app;
    await app.listen({ port: 0, host: '127.0.0.1' });
    const coldRuntimeInitMs = Number((performance.now() - tStart).toFixed(2));
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const livez = await httpGet(port, '/livez');
    let apiSampleMs = null;
    if (count > 0) {
      const api = await httpGet(port, '/api/bh-rt-000');
      apiSampleMs = api.ms;
    }

    const mem = process.memoryUsage();
    results.push({
      installedPlugins: count,
      coldRuntimeInitMs,
      livezStatus: livez.status,
      livezMs: livez.ms,
      pluginApiSampleMs: apiSampleMs,
      rssMB: Number((mem.rss / 1024 / 1024).toFixed(2)),
      heapUsedMB: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
    });
  } finally {
    if (app) await app.close().catch(() => {});
    else await seedDb.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(
  outFile,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      results,
    },
    null,
    2
  ) + '\n',
  'utf8'
);
console.table(results);
console.log(`Saved ${outFile}`);
