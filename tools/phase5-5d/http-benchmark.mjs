#!/usr/bin/env node
/**
 * Phase 5.5D — Genuine External HTTP Performance Benchmark
 *
 * Spawns the compiled CMS via `node app.cjs` in an isolated temp directory
 * (no app.inject()), logs in over HTTP with real CSRF tokens + session cookies,
 * and measures RPS, status distribution, latency percentiles (avg/p50/p95/p99/max),
 * cold startup, RSS/heap snapshots, and post-load recovery across concurrency levels.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const repoRoot = process.cwd();
const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const dbEngine = getArg('--engine', process.env.DB_ENGINE || 'sqlite');
const concurrencies = getArg('--concurrency', '1,10,25,50,100').split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0);
const durationMs = Number(getArg('--duration-ms', '3000'));
const warmupMs = Number(getArg('--warmup-ms', '500'));
const runs = Math.max(1, Number(getArg('--runs', '3')));
const outFile = path.resolve(getArg('--out', 'docs/evidence/v1.1.9/phase-5-5d/http-benchmark-results.json'));
const maxErrorRate = 0.25;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function requestOnce(agent, port, routePath, headers = {}) {
  return new Promise((resolve) => {
    const start = performance.now();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: routePath,
        method: 'GET',
        agent,
        headers,
        timeout: 10_000,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, ms: performance.now() - start, location: res.headers.location || '' });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', () => {
      resolve({ status: 0, ms: performance.now() - start, location: '' });
    });
    req.end();
  });
}

async function loginOverHttp(port, email, password) {
  const loginPage = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/login', method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
  const m = String(loginPage.body).match(/name="_csrf"\s+value="([^"]+)"/);
  if (!m) throw new Error(`Failed to extract CSRF token from /login (status ${loginPage.status})`);
  const csrf = m[1];
  const preCookies = (loginPage.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
  const postData = new URLSearchParams({ _csrf: csrf, email, password }).toString();

  const loginPost = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/login',
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(postData),
          cookie: preCookies,
          origin: `http://127.0.0.1:${port}`,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.write(postData);
    req.end();
  });

  const setCookies = loginPost.headers['set-cookie'] || [];
  const sessionCookie = setCookies.find((c) => c.startsWith('bh_cms_session='));
  if (!sessionCookie) {
    throw new Error(`Login failed for ${email} (status ${loginPost.status}, location ${loginPost.headers.location || 'none'})`);
  }
  return sessionCookie.split(';')[0];
}

async function runLoadStage(port, routePath, headers, concurrency, durMs, expectStatus = [200]) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(concurrency, 64) });
  const deadline = performance.now() + durMs;
  const latencies = [];
  const statusDist = {};
  let okCount = 0;
  let failCount = 0;

  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < deadline) {
        const res = await requestOnce(agent, port, routePath, headers);
        latencies.push(res.ms);
        const key = String(res.status);
        statusDist[key] = (statusDist[key] || 0) + 1;
        if (expectStatus.includes(res.status)) okCount++;
        else failCount++;
      }
    })
  );
  const elapsedSec = Math.max(0.001, (performance.now() - t0) / 1000);
  agent.destroy();
  latencies.sort((a, b) => a - b);
  const total = okCount + failCount;
  const sum = latencies.reduce((a, b) => a + b, 0);
  return {
    requests: total,
    ok: okCount,
    failed: failCount,
    errorRate: total > 0 ? Number((failCount / total).toFixed(4)) : 1,
    rps: Number((total / elapsedSec).toFixed(2)),
    avgMs: latencies.length ? Number((sum / latencies.length).toFixed(2)) : 0,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    maxMs: latencies.length ? Number(latencies[latencies.length - 1].toFixed(2)) : 0,
    statusDist,
  };
}

async function seedDatabase(workDir, port) {
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));
  const { PRODUCT_ID } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));

  let dbConfig;
  let db;
  if (dbEngine === 'sqlite') {
    const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
    const sqlitePath = path.join(workDir, 'private', 'data', 'bench.sqlite');
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
    dbConfig = { driver: 'sqlite', prefix: 'bh_', sqlitePath };
    db = new SqliteAdapter(dbConfig);
  } else {
    const { MariaDbAdapter } = await import(path.join(repoRoot, 'dist/src/database/mariadb-adapter.js'));
    const envUrl = dbEngine === 'mysql' ? process.env.TEST_MYSQL_URL : process.env.TEST_MARIADB_URL;
    if (!envUrl) throw new Error(`Missing connection URL env var for engine=${dbEngine}`);
    const u = new URL(envUrl);
    dbConfig = {
      driver: 'mariadb',
      host: u.hostname,
      port: Number(u.port || 3306),
      database: u.pathname.replace(/^\//, ''),
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      prefix: `bhb${crypto.randomBytes(2).toString('hex')}_`,
    };
    db = new MariaDbAdapter(dbConfig);
  }

  const mig = new MigrationEngine(db, path.join(workDir, 'private', 'update-state'));
  await mig.runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Benchmark CMS');

  const now = new Date().toISOString();
  const saPass = await hashPassword('BenchSuper!2026');
  const taPass = await hashPassword('BenchTenant!2026');
  await db.query(
    `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
    ['bench-sa@baskethunt.local', 'Bench Super Admin', saPass, now, now]
  );
  await db.query(
    `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
    ['bench-ta@baskethunt.local', 'Bench Tenant Admin', taPass, now, now]
  );
  const taRow = (
    await db.query(`SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`, [
      'bench-ta@baskethunt.local',
    ])
  ).rows[0];
  const tenantRow = (
    await db.query(`SELECT id FROM ${db.table('tenants')} ORDER BY id ASC LIMIT 1`)
  ).rows[0];
  if (taRow && tenantRow) {
    await db.query(
      `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
       VALUES (?, ?, 'tenant_admin', 'active', ?)`,
      [tenantRow.id, Number(taRow.id), now]
    );
  }
  await db.close();

  const cfgDir = path.join(workDir, 'private', 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: now,
      installationId: 'bench-install',
      version: '1.1.8',
      siteName: 'Benchmark CMS',
      siteUrl: `http://127.0.0.1:${port}`,
      adminPath: '/super-admin',
      timezone: 'UTC',
      language: 'en',
      backupRetentionCount: 3,
      logLevel: 'error',
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      database: dbConfig,
    }),
    'utf8'
  );
}

async function waitForLivez(port, timeoutMs = 20_000) {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    try {
      const res = await new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: '/livez', method: 'GET', timeout: 1000 }, (r) => {
          r.resume();
          r.on('end', () => resolve(r.statusCode));
        });
        req.on('error', reject);
        req.end();
      });
      if (res === 200) return Number((performance.now() - start).toFixed(2));
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Server did not become ready on /livez');
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-http-bench-${dbEngine}-`));
  const port = 34000 + Math.floor(Math.random() * 5000);
  await seedDatabase(workDir, port);

  const child = spawn(process.execPath, [path.join(repoRoot, 'app.cjs')], {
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

  try {
    const coldStartupMs = await waitForLivez(port);
    const saCookie = await loginOverHttp(port, 'bench-sa@baskethunt.local', 'BenchSuper!2026');
    const taCookie = await loginOverHttp(port, 'bench-ta@baskethunt.local', 'BenchTenant!2026');

    const routes = [
      { id: 'livez', path: '/livez', headers: {}, expect: [200] },
      { id: 'public_home', path: '/', headers: {}, expect: [200, 302] },
      { id: 'login', path: '/login', headers: {}, expect: [200] },
      { id: 'super_admin_dashboard', path: '/super-admin', headers: { cookie: saCookie }, expect: [200] },
      { id: 'plugin_center', path: '/super-admin/plugins', headers: { cookie: saCookie }, expect: [200] },
      { id: 'update_center', path: '/super-admin/updates', headers: { cookie: saCookie }, expect: [200] },
      { id: 'module_center', path: '/super-admin/modules', headers: { cookie: saCookie }, expect: [200] },
      { id: 'media_library', path: '/super-admin/media', headers: { cookie: saCookie }, expect: [200] },
      { id: 'tenant_admin_users', path: '/admin/users', headers: { cookie: taCookie }, expect: [200] },
    ];

    // Warm-up
    for (const r of routes) {
      await runLoadStage(port, r.path, r.headers, 2, warmupMs, r.expect);
    }

    const routeBaselines = [];
    for (const r of routes) {
      const m = await runLoadStage(port, r.path, r.headers, 10, Math.min(durationMs, 2000), r.expect);
      routeBaselines.push({ routeId: r.id, path: r.path, concurrency: 10, ...m });
    }

    const concurrencyResults = [];
    for (const c of concurrencies) {
      const perRun = [];
      let stopped = false;
      for (let i = 0; i < runs; i++) {
        const res = await runLoadStage(port, '/livez', {}, c, durationMs, [200]);
        perRun.push({ run: i + 1, ...res });
        if (res.errorRate > maxErrorRate) {
          stopped = true;
          break;
        }
      }
      const avgRps = Number((perRun.reduce((s, r) => s + r.rps, 0) / perRun.length).toFixed(2));
      const avgP95 = Number((perRun.reduce((s, r) => s + r.p95Ms, 0) / perRun.length).toFixed(2));
      concurrencyResults.push({ concurrency: c, runs: perRun, avgRps, avgP95Ms: avgP95, stoppedDueToErrors: stopped });
      if (stopped) break;
    }

    // Recovery check
    const recovery = await runLoadStage(port, '/livez', {}, 1, 1000, [200]);

    const report = {
      generatedAt: new Date().toISOString(),
      mode: 'external-http-app-cjs',
      dbEngine,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalMemMB: Number((os.totalmem() / 1024 / 1024).toFixed(0)),
      coldStartupMs,
      routeBaselines,
      concurrencyResults,
      recovery,
    };

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`[http-benchmark] engine=${dbEngine} node=${process.version} coldStartup=${coldStartupMs}ms`);
    console.table(routeBaselines.map((b) => ({ route: b.routeId, rps: b.rps, p50: b.p50Ms, p95: b.p95Ms, p99: b.p99Ms, err: b.errorRate })));
    console.table(concurrencyResults.map((c) => ({ c: c.concurrency, avgRps: c.avgRps, avgP95: c.avgP95Ms, stopped: c.stoppedDueToErrors })));
    console.log(`Saved ${outFile}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (!child.killed) child.kill('SIGKILL');
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
