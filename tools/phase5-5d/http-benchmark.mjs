#!/usr/bin/env node
/**
 * Phase 5.5D1 — Genuine External HTTP Performance & Concurrency Benchmark
 *
 * Spawns compiled `node app.cjs` in an isolated temp directory (no app.inject()),
 * seeds a genuine signed DB-backed synthetic plugin, authenticates real Super Admin
 * and Tenant Admin sessions via HTTP POST /login with CSRF, and provides:
 *   - Explicit network & HTTP error diagnostics (ECONNRESET, ECONNREFUSED, ETIMEDOUT,
 *     EPIPE, SOCKET_HANG_UP, CONN_TIMEOUT, HTTP_429, HTTP_500, HTTP_502, HTTP_503, etc.)
 *   - Connection establishment time (connectMs), request duration (totalMs), socket reuse
 *   - Controlled modes: --connection-mode keep-alive|fresh and --ramp-up burst|gradual
 *   - Routes: /super-admin, /super-admin/tenants, /super-admin/plugins,
 *     /super-admin/updates, /admin/users, /api/v1/plugins/bh-bench-plugin, and
 *     supplementary /livez
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { ZipArchive } from 'archiver';

const repoRoot = process.cwd();
const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const dbEngine = getArg('--engine', process.env.DB_ENGINE || 'sqlite');
const concurrencies = getArg('--concurrency', '1,10,25,50,100,250,500').split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0);
const durationMs = Number(getArg('--duration-ms', '2000'));
const warmupMs = Number(getArg('--warmup-ms', '400'));
const runs = Math.max(1, Number(getArg('--runs', '2')));
const connectionMode = getArg('--connection-mode', 'keep-alive'); // keep-alive | fresh
const rampUpMode = getArg('--ramp-up', 'burst'); // burst | gradual
const strictFail = getArg('--strict', 'false') !== 'false';
const outFile = path.resolve(getArg('--out', `docs/evidence/v1.1.9/phase-5-6/results/http-benchmark-${dbEngine}-${connectionMode}-${rampUpMode}.json`));
const maxErrorRate = Number(getArg('--max-error-rate', '0.95')); // allow diagnostic capture even at high error rates

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function classifyError(err) {
  if (!err) return 'UNKNOWN_NET_ERR';
  const code = err.code || '';
  if (code === 'ECONNRESET') return 'ECONNRESET';
  if (code === 'ECONNREFUSED') return 'ECONNREFUSED';
  if (code === 'ETIMEDOUT') return 'ETIMEDOUT';
  if (code === 'EPIPE') return 'EPIPE';
  if (code === 'ECONNABORTED') return 'ECONNABORTED';
  if (/socket hang up/i.test(err.message || '')) return 'SOCKET_HANG_UP';
  if (/conn.*timeout|timed out|timeout/i.test(err.message || '')) return 'CONN_TIMEOUT';
  return code || err.name || 'UNKNOWN_NET_ERR';
}

function getProcessMetrics(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'rss=,%cpu=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const parts = out.split(/\s+/).map(Number);
    return {
      rssMB: Number.isFinite(parts[0]) ? Number((parts[0] / 1024).toFixed(2)) : null,
      cpuPct: Number.isFinite(parts[1]) ? parts[1] : null,
    };
  } catch {
    return { rssMB: null, cpuPct: null };
  }
}

async function createSignedBenchPlugin(outPath, pluginId, keyId, privPem) {
  const manifest = JSON.stringify({
    schemaVersion: '1.0',
    pluginId,
    name: 'Bench Synthetic Plugin',
    version: '1.0.0',
    publisherId: 'bh-http-bench',
    description: 'Signed synthetic plugin for Phase 5.5D1 HTTP benchmark.',
    entryPoint: 'dist/index.js',
    minCmsVersion: '1.0.0',
    nodeVersion: '>=20.0.0',
    permissions: ['bench:read'],
    dependencies: {},
    requiresRestart: true,
    menus: [{ label: 'Bench Plugin', path: `/app/${pluginId}`, scope: 'both' }],
  });
  const entry = `export async function register(sdk) {
  const tbl = sdk.table('bench_items');
  const dbInit = sdk.db();
  const isMaria = dbInit.driver === 'mariadb';
  const qt = isMaria ? '\`' + tbl + '\`' : '"' + tbl + '"';
  await dbInit.executeDdl(
    isMaria
      ? 'CREATE TABLE IF NOT EXISTS ' + qt + ' (id INT PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, sku VARCHAR(64) NOT NULL, title VARCHAR(120) NOT NULL, INDEX idx_bench_t_sku (tenant_id, sku)) ENGINE=InnoDB'
      : 'CREATE TABLE IF NOT EXISTS ' + qt + ' (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, sku TEXT NOT NULL, title TEXT NOT NULL)'
  );
  if (!isMaria) {
    await dbInit.executeDdl('CREATE INDEX IF NOT EXISTS idx_' + tbl + '_t_sku ON ' + qt + ' (tenant_id, sku)');
  }
  const existing = await dbInit.query('SELECT COUNT(*) AS cnt FROM ' + qt);
  if (Number(existing.rows[0]?.cnt || 0) === 0) {
    for (let i = 1; i <= 50; i++) {
      await dbInit.query('INSERT INTO ' + qt + ' (id, tenant_id, sku, title) VALUES (?, ?, ?, ?)', [i, 'tn_primary_001', 'SKU-' + String(i).padStart(4, '0'), 'Bench Item #' + i]);
    }
  }
  sdk.registerRoute('GET', '/api/v1/plugins/${pluginId}', async (req, reply) => {
    if (!req.cmsSession) return reply.code(401).send({ error: 'Authentication required' });
    const { activeTenant } = await sdk.resolveTenant(req);
    const db = sdk.db();
    const res = await db.query('SELECT id, sku, title FROM ' + qt + ' WHERE tenant_id = ? AND sku >= ? ORDER BY sku ASC LIMIT 10', [activeTenant.tenant_id, 'SKU-0001']);
    return reply.send({ ok: true, pluginId: '${pluginId}', tenantId: activeTenant.tenant_id, itemCount: res.rows.length, items: res.rows });
  });
}\n`;
  const checksums = JSON.stringify({ 'plugin.json': sha256(manifest), 'dist/index.js': sha256(entry) });
  const sig = crypto.sign(null, Buffer.from(checksums), privPem).toString('base64');
  const signature = JSON.stringify({ algorithm: 'ed25519', publisherId: 'bh-http-bench', keyId, signedAt: new Date().toISOString(), signatureBase64: sig });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', resolve); archive.on('error', reject); archive.pipe(out);
    archive.append(manifest, { name: 'plugin.json' });
    archive.append(entry, { name: 'dist/index.js' });
    archive.append(checksums, { name: 'checksums.json' });
    archive.append(signature, { name: 'signature.json' });
    void archive.finalize();
  });
}

function requestOnce(agent, port, routePath, headers = {}, validateBody = null) {
  return new Promise((resolve) => {
    const start = performance.now();
    let connectMs = 0;
    let reused = false;
    let settled = false;
    const done = (payload) => { if (!settled) { settled = true; resolve(payload); } };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: routePath,
        method: 'GET',
        agent,
        headers: connectionMode === 'fresh' ? { ...headers, Connection: 'close' } : headers,
        timeout: 10_000,
      },
      (res) => {
        let body = '';
        if (validateBody) {
          res.on('data', (c) => { if (body.length < 4096) body += c; });
        } else {
          res.resume();
        }
        res.on('end', () => {
          const valid = validateBody ? validateBody(res.statusCode || 0, body) : true;
          const status = res.statusCode || 0;
          done({
            status,
            bucket: status >= 200 && status < 400 ? `HTTP_${status}` : `HTTP_${status}`,
            ms: performance.now() - start,
            connectMs,
            reused,
            valid,
          });
        });
      }
    );
    req.on('socket', (sock) => {
      reused = req.reusedSocket;
      if (!reused && sock.connecting) {
        const ct0 = performance.now();
        sock.once('connect', () => { connectMs = performance.now() - ct0; });
      }
    });
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('Request timeout'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (err) => {
      done({
        status: 0,
        bucket: classifyError(err),
        ms: performance.now() - start,
        connectMs,
        reused,
        valid: false,
      });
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
      (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); }
    );
    req.on('error', reject);
    req.write(postData);
    req.end();
  });

  const setCookies = loginPost.headers['set-cookie'] || [];
  const sessionCookie = setCookies.find((c) => c.startsWith('bh_cms_session='));
  if (!sessionCookie) throw new Error(`Login failed for ${email} (status ${loginPost.status})`);
  return sessionCookie.split(';')[0];
}

async function runLoadStage(port, routePath, headers, concurrency, durMs, expectStatus = [200], serverPid = null, validateBody = null) {
  const agent = connectionMode === 'fresh'
    ? false
    : new http.Agent({ keepAlive: true, maxSockets: Math.max(concurrency, 64) });
  const deadline = performance.now() + durMs;
  const latencies = [];
  const connectTimes = [];
  const errorBuckets = {};
  const statusDist = {};
  let okCount = 0;
  let failCount = 0;
  let reusedCount = 0;
  let maxActiveSockets = 0;

  const t0 = performance.now();
  const rampDelayMs = rampUpMode === 'gradual' && concurrency > 1 ? Math.min(250, Math.floor(durMs * 0.25)) : 0;

  await Promise.all(
    Array.from({ length: concurrency }, async (_, idx) => {
      if (rampDelayMs > 0) {
        await new Promise((r) => setTimeout(r, Math.floor((idx / concurrency) * rampDelayMs)));
      }
      while (performance.now() < deadline) {
        if (agent && agent.sockets) {
          let active = 0;
          for (const k of Object.keys(agent.sockets)) active += agent.sockets[k]?.length || 0;
          if (active > maxActiveSockets) maxActiveSockets = active;
        }
        const res = await requestOnce(agent, port, routePath, headers, validateBody);
        latencies.push(res.ms);
        if (res.connectMs > 0) connectTimes.push(res.connectMs);
        if (res.reused) reusedCount++;
        const skey = res.status > 0 ? String(res.status) : res.bucket;
        statusDist[skey] = (statusDist[skey] || 0) + 1;
        if (expectStatus.includes(res.status) && res.valid) {
          okCount++;
        } else {
          failCount++;
          errorBuckets[res.bucket] = (errorBuckets[res.bucket] || 0) + 1;
        }
      }
    })
  );
  const elapsedSec = Math.max(0.001, (performance.now() - t0) / 1000);
  const procMetrics = serverPid ? getProcessMetrics(serverPid) : { rssMB: null, cpuPct: null };
  if (agent && typeof agent.destroy === 'function') agent.destroy();
  latencies.sort((a, b) => a - b);
  connectTimes.sort((a, b) => a - b);
  const total = okCount + failCount;
  const sum = latencies.reduce((a, b) => a + b, 0);
  return {
    requests: total,
    ok: okCount,
    failed: failCount,
    errorRate: total > 0 ? Number((failCount / total).toFixed(4)) : 1,
    errorBuckets,
    statusDist,
    rps: Number((total / elapsedSec).toFixed(2)),
    avgMs: latencies.length ? Number((sum / latencies.length).toFixed(2)) : 0,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    maxMs: latencies.length ? Number(latencies[latencies.length - 1].toFixed(2)) : 0,
    avgConnectMs: connectTimes.length ? Number((connectTimes.reduce((a, b) => a + b, 0) / connectTimes.length).toFixed(2)) : 0,
    reusedSocketRatio: total > 0 ? Number((reusedCount / total).toFixed(4)) : 0,
    maxActiveSockets,
    serverRssMB: procMetrics.rssMB,
    serverCpuPct: procMetrics.cpuPct,
  };
}

async function seedDatabase(workDir, port) {
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));
  const { PRODUCT_ID } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));
  const { PluginPackageService } = await import(path.join(repoRoot, 'dist/src/enterprise/plugin-package-service.js'));
  const { createAppPaths } = await import(path.join(repoRoot, 'dist/src/core/paths.js'));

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

  const paths = createAppPaths({ appRoot: workDir, releaseDir: repoRoot, sharedRoot: path.join(workDir, 'private') });
  await new MigrationEngine(db, path.join(workDir, 'private', 'update-state')).runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Benchmark CMS');

  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
    ['bench-sa@baskethunt.local', 'Bench Super Admin', await hashPassword('BenchSuper!2026'), now, now]
  );
  await db.query(
    `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
    ['bench-ta@baskethunt.local', 'Bench Tenant Admin', await hashPassword('BenchTenant!2026'), now, now]
  );
  const taRow = (await db.query(`SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`, ['bench-ta@baskethunt.local'])).rows[0];
  const tenantRow = (await db.query(`SELECT tenant_id FROM ${db.table('tenants')} ORDER BY is_primary DESC, id ASC LIMIT 1`)).rows[0];
  const primaryTenantId = String(tenantRow.tenant_id);
  await db.query(
    `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at) VALUES (?, ?, 'tenant_admin', 'active', ?)`,
    [primaryTenantId, Number(taRow.id), now]
  );

  const pluginSvc = new PluginPackageService(paths, () => db);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = await pluginSvc.trustPublisher({
    publisherId: 'bh-http-bench',
    displayName: 'HTTP Bench Publisher',
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    actorEmail: 'bench-sa@baskethunt.local',
  });
  const pluginZip = path.join(workDir, 'bh-bench-plugin.zip');
  await createSignedBenchPlugin(pluginZip, 'bh-bench-plugin', pub.key_id, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const staged = await pluginSvc.verifyAndStageZip(pluginZip);
  await pluginSvc.installStagedPackage({ stagedId: staged.stagedId, actorEmail: 'bench-sa@baskethunt.local' });
  await pluginSvc.setPluginStatus('bh-bench-plugin', 'active', 'bench-sa@baskethunt.local');
  await pluginSvc.assignPluginToTenant({ pluginId: 'bh-bench-plugin', tenantId: primaryTenantId, enabled: true, actorEmail: 'bench-sa@baskethunt.local' });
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
          r.resume(); r.on('end', () => resolve(r.statusCode));
        });
        req.on('error', reject); req.end();
      });
      if (res === 200) return Number((performance.now() - start).toFixed(2));
    } catch {}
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
      COOKIE_SECURE: 'false',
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

    const targets = [
      { id: 'super_admin_dashboard', path: '/super-admin', headers: { cookie: saCookie }, expect: [200], kind: 'db-backed-app' },
      { id: 'super_admin_tenants', path: '/super-admin/tenants', headers: { cookie: saCookie }, expect: [200], kind: 'db-backed-app' },
      { id: 'super_admin_plugins', path: '/super-admin/plugins', headers: { cookie: saCookie }, expect: [200], kind: 'db-backed-app' },
      { id: 'super_admin_updates', path: '/super-admin/updates', headers: { cookie: saCookie }, expect: [200], kind: 'db-backed-app' },
      { id: 'tenant_admin_users', path: '/admin/users', headers: { cookie: taCookie }, expect: [200], kind: 'db-backed-app' },
      {
        id: 'plugin_api',
        path: '/api/v1/plugins/bh-bench-plugin',
        headers: { cookie: taCookie, accept: 'application/json' },
        expect: [200],
        kind: 'db-backed-plugin-api',
        validateBody: (st, body) => st === 200 && body.includes('"ok":true'),
      },
      { id: 'livez', path: '/livez', headers: {}, expect: [200], kind: 'supplementary-health' },
    ];

    for (const t of targets) {
      await runLoadStage(port, t.path, t.headers, 2, warmupMs, t.expect, child.pid, t.validateBody || null);
    }

    const concurrencyByRoute = {};
    for (const target of targets) {
      const stages = [];
      for (const c of concurrencies) {
        const perRun = [];
        let stopped = false;
        for (let i = 0; i < runs; i++) {
          const res = await runLoadStage(port, target.path, target.headers, c, durationMs, target.expect, child.pid, target.validateBody || null);
          perRun.push({ run: i + 1, ...res });
          if (res.errorRate > maxErrorRate) {
            stopped = true;
            break;
          }
        }
        const mergedErrors = {};
        for (const r of perRun) {
          for (const [k, v] of Object.entries(r.errorBuckets)) mergedErrors[k] = (mergedErrors[k] || 0) + v;
        }
        stages.push({
          concurrency: c,
          avgRps: Number((perRun.reduce((s, r) => s + r.rps, 0) / perRun.length).toFixed(2)),
          avgP95Ms: Number((perRun.reduce((s, r) => s + r.p95Ms, 0) / perRun.length).toFixed(2)),
          avgErrorRate: Number((perRun.reduce((s, r) => s + r.errorRate, 0) / perRun.length).toFixed(4)),
          avgConnectMs: Number((perRun.reduce((s, r) => s + r.avgConnectMs, 0) / perRun.length).toFixed(2)),
          avgReuseRatio: Number((perRun.reduce((s, r) => s + r.reusedSocketRatio, 0) / perRun.length).toFixed(4)),
          peakRssMB: Math.max(...perRun.map((r) => r.serverRssMB || 0)),
          errorBuckets: mergedErrors,
          stoppedDueToErrors: stopped,
          runs: perRun,
        });
        if (stopped) break;
      }
      concurrencyByRoute[target.id] = { path: target.path, kind: target.kind, stages };
    }

    const recovery = await runLoadStage(port, '/super-admin', { cookie: saCookie }, 1, 1000, [200], child.pid);

    const report = {
      generatedAt: new Date().toISOString(),
      mode: 'external-http-app-cjs',
      dbEngine,
      connectionMode,
      rampUpMode,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalMemMB: Number((os.totalmem() / 1024 / 1024).toFixed(0)),
      coldStartupMs,
      concurrencyByRoute,
      recovery,
    };

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

    console.log(`[http-benchmark] engine=${dbEngine} conn=${connectionMode} ramp=${rampUpMode} cold=${coldStartupMs}ms`);
    for (const [id, data] of Object.entries(concurrencyByRoute)) {
      console.log(`\n=== ${id} (${data.path}) ===`);
      console.table(data.stages.map((s) => ({
        c: s.concurrency,
        rps: s.avgRps,
        p95: s.avgP95Ms,
        err: s.avgErrorRate,
        reuse: s.avgReuseRatio,
        connMs: s.avgConnectMs,
        rssMB: s.peakRssMB,
        errors: JSON.stringify(s.errorBuckets),
      })));
    }
    console.log(`Saved ${outFile}`);
    if (strictFail && recovery.errorRate > 0) process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!child.killed) child.kill('SIGKILL');
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
