#!/usr/bin/env node
/**
 * Phase 5.5D — Hosting Resource Profile Benchmark (Node.js Heap-Bounded)
 *
 * Clearly distinguishes Node.js `--max-old-space-size` heap limits from OS-level
 * cgroup RAM limits (not available natively on macOS without Docker/Linux).
 * Profiles A: 512 MiB (heap 256 MB), B: 1 GiB (heap 384 MB),
 * C: 2 GiB (heap 768 MB), D: 4 GiB (heap 1536 MB).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const repoRoot = process.cwd();
const outFile = path.resolve('docs/evidence/v1.1.9/phase-5-5d/hosting-profiles-results.json');

const PROFILES = [
  { id: 'A_512MiB_node_heap_256', tier: '512 MiB target', maxOldSpaceMB: 256 },
  { id: 'B_1GiB_node_heap_384', tier: '1 GiB target', maxOldSpaceMB: 384 },
  { id: 'C_2GiB_node_heap_768', tier: '2 GiB target', maxOldSpaceMB: 768 },
  { id: 'D_4GiB_node_heap_1536', tier: '4 GiB target', maxOldSpaceMB: 1536 },
];

function rssMB(pid) {
  try {
    const kb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim());
    return Number.isFinite(kb) ? Number((kb / 1024).toFixed(2)) : null;
  } catch { return null; }
}

function getOnce(agent, port, p) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const req = http.request({ hostname: '127.0.0.1', port, path: p, method: 'GET', agent, timeout: 5000 }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode || 0, ms: performance.now() - t0 }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ status: 0, ms: performance.now() - t0 }));
    req.end();
  });
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-host-prof-'));
  const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { PRODUCT_ID } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));

  const dbPath = path.join(workDir, 'private', 'data', 'hp.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  const mig = new MigrationEngine(db, path.join(workDir, 'private', 'update-state'));
  await mig.runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Hosting Profile CMS');
  await db.close();

  const port = 44000 + Math.floor(Math.random() * 2000);
  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'private', 'config', 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID, installed: true, installedAt: new Date().toISOString(), installationId: 'hp',
      version: '1.1.8', siteName: 'Hosting Profile CMS', siteUrl: `http://127.0.0.1:${port}`,
      adminPath: '/super-admin', timezone: 'UTC', language: 'en', backupRetentionCount: 1, logLevel: 'error',
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath },
    }),
    'utf8'
  );

  const results = [];
  try {
    for (const prof of PROFILES) {
      const child = spawn(
        process.execPath,
        [`--max-old-space-size=${prof.maxOldSpaceMB}`, path.join(repoRoot, 'app.cjs')],
        {
          cwd: repoRoot,
          env: {
            ...process.env, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1',
            BH_SHARED_ROOT: path.join(workDir, 'private'), BH_RELEASE_DIR: repoRoot,
            BH_DISABLE_AUTO_UPDATER: 'true', BH_DISABLE_IMAGE_BACKFILL: 'true', LOG_LEVEL: 'error',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      let started = false;
      let startupMs = null;
      const t0 = performance.now();
      const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
      while (performance.now() - t0 < 15_000) {
        const r = await getOnce(agent, port, '/livez');
        if (r.status === 200) { started = true; startupMs = Number((performance.now() - t0).toFixed(2)); break; }
        await new Promise((r2) => setTimeout(r2, 80));
      }

      const idleRss = started ? rssMB(child.pid) : null;
      let ok = 0, fail = 0;
      const deadline = performance.now() + 5000;
      if (started) {
        await Promise.all(Array.from({ length: 16 }, async () => {
          while (performance.now() < deadline) {
            const r = await getOnce(agent, port, '/login');
            if (r.status === 200) ok++; else fail++;
          }
        }));
      }
      const peakRss = started ? rssMB(child.pid) : null;
      agent.destroy();

      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });

      results.push({
        profile: prof.id,
        tier: prof.tier,
        limitType: 'node-v8-max-old-space-size (not OS cgroup)',
        maxOldSpaceMB: prof.maxOldSpaceMB,
        started,
        startupMs,
        idleRssMB: idleRss,
        postLoadRssMB: peakRss,
        loadOkReqs: ok,
        loadFailReqs: fail,
        rps: Number((ok / 5).toFixed(2)),
      });
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), nodeVersion: process.version, platform: process.platform, arch: process.arch, results }, null, 2) + '\n', 'utf8');
    console.table(results);
    console.log(`Saved ${outFile}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
