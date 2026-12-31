#!/usr/bin/env node
/**
 * Phase 5.5D — Application Memory & Restart Stability Benchmark
 *
 * Spawns `node app.cjs` in an isolated temp directory, sends sustained HTTP load,
 * records periodic RSS samples, and performs N genuine application restart cycles.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const repoRoot = process.cwd();
const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const durationSec = Number(getArg('--duration-sec', '15'));
const sampleIntervalSec = Number(getArg('--sample-sec', '3'));
const restartCycles = Number(getArg('--restart-cycles', '20'));
const outFile = path.resolve(getArg('--out', 'docs/evidence/v1.1.9/phase-5-5d/memory-stability.json'));

function getProcessRssMB(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const kb = Number(out);
    return Number.isFinite(kb) ? Number((kb / 1024).toFixed(2)) : null;
  } catch {
    return null;
  }
}

function httpGet(port, p) {
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: p, method: 'GET', timeout: 3000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode || 0));
    });
    req.on('error', () => resolve(0));
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.end();
  });
}

async function waitLivez(port, timeoutMs = 15_000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if ((await httpGet(port, '/livez')) === 200) return Number((performance.now() - t0).toFixed(2));
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for /livez');
}

function startServer(workDir, port) {
  return spawn(process.execPath, [path.join(repoRoot, 'app.cjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOST: '127.0.0.1',
      BH_SHARED_ROOT: path.join(workDir, 'private'),
      BH_RELEASE_DIR: repoRoot,
      BH_DISABLE_AUTO_UPDATER: 'true',
      BH_DISABLE_IMAGE_BACKFILL: 'true',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stopServer(child) {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-mem-stab-'));
  const port = 39000 + Math.floor(Math.random() * 4000);
  const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { PRODUCT_ID } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));

  const dbPath = path.join(workDir, 'private', 'data', 'stab.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  const mig = new MigrationEngine(db, path.join(workDir, 'private', 'update-state'));
  await mig.runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Stability CMS');
  await db.close();

  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'private', 'config', 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: new Date().toISOString(),
      installationId: 'stab-install',
      version: '1.1.8',
      siteName: 'Stability CMS',
      siteUrl: `http://127.0.0.1:${port}`,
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

  const samples = [];
  const restarts = [];

  try {
    let child = startServer(workDir, port);
    const coldMs = await waitLivez(port);
    let okReqs = 0;
    let failReqs = 0;
    const deadline = performance.now() + durationSec * 1000;
    let nextSample = performance.now();

    while (performance.now() < deadline) {
      const st = await httpGet(port, '/login');
      if (st === 200) okReqs++;
      else failReqs++;
      const now = performance.now();
      if (now >= nextSample) {
        samples.push({
          elapsedSec: Number(((durationSec * 1000 - (deadline - now)) / 1000).toFixed(1)),
          rssMB: getProcessRssMB(child.pid),
          okReqs,
          failReqs,
        });
        nextSample = now + sampleIntervalSec * 1000;
      }
    }
    await stopServer(child);

    // N restart cycles
    for (let i = 1; i <= restartCycles; i++) {
      const c = startServer(workDir, port);
      const startMs = await waitLivez(port);
      const rssMB = getProcessRssMB(c.pid);
      restarts.push({ cycle: i, startupMs: startMs, rssMB });
      await stopServer(c);
    }

    const report = {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      durationSec,
      coldStartupMs: coldMs,
      totalOkRequests: okReqs,
      totalFailedRequests: failReqs,
      samples,
      restartCyclesCompleted: restarts.length,
      avgRestartMs: Number((restarts.reduce((s, r) => s + r.startupMs, 0) / Math.max(1, restarts.length)).toFixed(2)),
      maxRestartMs: Math.max(...restarts.map((r) => r.startupMs), 0),
      restarts,
    };

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`[memory-stability] duration=${durationSec}s ok=${okReqs} fail=${failReqs} restarts=${restarts.length} avgRestart=${report.avgRestartMs}ms`);
    console.log(`Saved ${outFile}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
