#!/usr/bin/env node
/**
 * Phase 5.5D — Genuine External HTTP Performance & Concurrency Benchmark
 *
 * Spawns the compiled CMS via `node app.cjs` in an isolated temp directory
 * (never uses app.inject()), seeds a genuine signed synthetic plugin,
 * authenticates via real HTTP POST /login with CSRF + session cookies,
 * measures all 12 representative routes (strictly requiring 200 OK where expected),
 * and executes concurrency tests (1, 10, 25, 50, 100, 250, 500) on
 * database-backed application routes separately from the supplementary /livez probe.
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
const runs = Math.max(1, Number(getArg('--runs', '3')));
const strictFail = getArg('--strict', 'true') !== 'false';
const outFile = path.resolve(getArg('--out', 'docs/evidence/v1.1.9/phase-5-5d/http-benchmark-results.json'));
const maxErrorRate = 0.05; // 5% stops higher stress stage safely

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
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
    description: 'Signed synthetic plugin for Phase 5.5D HTTP benchmark.',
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
  sdk.registerRoute('GET', '/app/${pluginId}', async (req, reply) => {
    if (!req.cmsSession) return reply.code(401).send({ error: 'Authentication required' });
    const { activeTenant } = await sdk.resolveTenant(req);
    const db = sdk.db();
    const res = await db.query('SELECT id, sku, title FROM ' + qt + ' WHERE tenant_id = ? AND sku >= ? ORDER BY sku ASC LIMIT 10', [activeTenant.tenant_id, 'SKU-0001']);
    return sdk.renderPage(reply, 'Bench Plugin', '<h1>Bench Plugin Active</h1><p>Tenant rows: ' + res.rows.length + '</p>');
  });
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
  const signature = JSON.stringify({
    algorithm: 'ed25519',
    publisherId: 'bh-http-bench',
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

function requestOnce(agent, port, routePath, headers = {}, validateBody = null) {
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
        let body = '';
        if (validateBody) {
          res.on('data', (c) => {
            if (body.length < 4096) body += c;
          });
        } else {
          res.resume();
        }
        res.on('end', () => {
          const valid = validateBody ? validateBody(res.statusCode || 0, body) : true;
          resolve({ status: res.statusCode || 0, ms: performance.now() - start, valid });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ status: 0, ms: performance.now() - start, valid: false }));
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

async function runLoadStage(port, routePath, headers, concurrency, durMs, expectStatus = [200], serverPid = null, validateBody = null) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(concurrency, 64) });
  const deadline = performance.now() + durMs;
  const latencies = [];
  const statusDist = {};
  let okCount = 0;
  let failCount = 0;
  let invalidCount = 0;

  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < deadline) {
        const res = await requestOnce(agent, port, routePath, headers, validateBody);
        latencies.push(res.ms);
        const key = String(res.status);
        statusDist[key] = (statusDist[key] || 0) + 1;
        if (expectStatus.includes(res.status) && res.valid) okCount++;
        else {
          failCount++;
          if (!res.valid) invalidCount++;
        }
      }
    })
  );
  const elapsedSec = Math.max(0.001, (performance.now() - t0) / 1000);
  const procMetrics = serverPid ? getProcessMetrics(serverPid) : { rssMB: null, cpuPct: null };
  agent.destroy();
  latencies.sort((a, b) => a - b);
  const total = okCount + failCount;
  const sum = latencies.reduce((a, b) => a + b, 0);
  return {
    requests: total,
    ok: okCount,
    failed: failCount,
    invalidResponses: invalidCount,
    errorRate: total > 0 ? Number((failCount / total).toFixed(4)) : 1,
    rps: Number((total / elapsedSec).toFixed(2)),
    avgMs: latencies.length ? Number((sum / latencies.length).toFixed(2)) : 0,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    maxMs: latencies.length ? Number(latencies[latencies.length - 1].toFixed(2)) : 0,
    statusDist,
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
    await db.query(`SELECT tenant_id FROM ${db.table('tenants')} ORDER BY is_primary DESC, id ASC LIMIT 1`)
  ).rows[0];
  if (!taRow || !tenantRow || !tenantRow.tenant_id) {
    throw new Error('Failed to locate tenant_admin or primary tenant_id during benchmark seed');
  }
  const primaryTenantId = String(tenantRow.tenant_id);
  await db.query(
    `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
     VALUES (?, ?, 'tenant_admin', 'active', ?)`,
    [primaryTenantId, Number(taRow.id), now]
  );

  // Install & activate a genuine signed synthetic plugin for /app/:pluginId and /api/:pluginId benchmarks
  const pluginSvc = new PluginPackageService(paths, () => db);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = await pluginSvc.trustPublisher({
    publisherId: 'bh-http-bench',
    displayName: 'HTTP Bench Publisher',
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    actorEmail: 'bench-sa@baskethunt.local',
  });
  const pluginZip = path.join(workDir, 'bh-bench-plugin.zip');
  await createSignedBenchPlugin(
    pluginZip,
    'bh-bench-plugin',
    pub.key_id,
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  );
  const staged = await pluginSvc.verifyAndStageZip(pluginZip);
  await pluginSvc.installStagedPackage({ stagedId: staged.stagedId, actorEmail: 'bench-sa@baskethunt.local' });
  await pluginSvc.setPluginStatus('bh-bench-plugin', 'active', 'bench-sa@baskethunt.local');
  await pluginSvc.assignPluginToTenant({
    pluginId: 'bh-bench-plugin',
    tenantId: primaryTenantId,
    enabled: true,
    actorEmail: 'bench-sa@baskethunt.local',
  });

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
      { id: 'public_home', path: '/', headers: {}, expect: [200, 302], kind: 'app' },
      { id: 'login', path: '/login', headers: {}, expect: [200], kind: 'app' },
      { id: 'super_admin_dashboard', path: '/super-admin', headers: { cookie: saCookie }, expect: [200], kind: 'app' },
      { id: 'tenant_admin_dashboard', path: '/admin/users', headers: { cookie: taCookie }, expect: [200], kind: 'app' },
      { id: 'tenant_admin_settings', path: '/admin/settings', headers: { cookie: taCookie }, expect: [200], kind: 'app' },
      { id: 'plugin_center', path: '/super-admin/plugins', headers: { cookie: saCookie }, expect: [200], kind: 'app' },
      { id: 'update_center', path: '/super-admin/updates', headers: { cookie: saCookie }, expect: [200], kind: 'app' },
      { id: 'module_center', path: '/super-admin/modules', headers: { cookie: saCookie }, expect: [200], kind: 'app' },
      { id: 'media_library', path: '/super-admin/media', headers: { cookie: saCookie }, expect: [200], kind: 'app' },
      { id: 'plugin_page', path: '/app/bh-bench-plugin', headers: { cookie: taCookie }, expect: [200], kind: 'app' },
      {
        id: 'plugin_api',
        path: '/api/v1/plugins/bh-bench-plugin',
        headers: { cookie: taCookie, accept: 'application/json' },
        expect: [200],
        kind: 'app',
        validateBody: (st, body) => st === 200 && body.includes('"ok":true'),
      },
      { id: 'livez', path: '/livez', headers: {}, expect: [200], kind: 'health' },
    ];

    // Warm-up
    for (const r of routes) {
      await runLoadStage(port, r.path, r.headers, 2, warmupMs, r.expect, child.pid, r.validateBody || null);
    }

    const routeBaselines = [];
    for (const r of routes) {
      const m = await runLoadStage(port, r.path, r.headers, 10, Math.min(durationMs, 2000), r.expect, child.pid, r.validateBody || null);
      routeBaselines.push({ routeId: r.id, path: r.path, kind: r.kind, concurrency: 10, ...m });
    }

    // Genuine DB-backed application concurrency tests (1..500) + supplementary /livez
    const concurrencyTargets = [
      { id: 'super_admin_dashboard', path: '/super-admin', headers: { cookie: saCookie }, expect: [200], kind: 'db-backed-app' },
      { id: 'tenant_admin_dashboard', path: '/admin/users', headers: { cookie: taCookie }, expect: [200], kind: 'db-backed-app' },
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

    const concurrencyByRoute = {};
    for (const target of concurrencyTargets) {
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
        const avgRps = Number((perRun.reduce((s, r) => s + r.rps, 0) / perRun.length).toFixed(2));
        const avgP95 = Number((perRun.reduce((s, r) => s + r.p95Ms, 0) / perRun.length).toFixed(2));
        const avgErr = Number((perRun.reduce((s, r) => s + r.errorRate, 0) / perRun.length).toFixed(4));
        const peakRss = Math.max(...perRun.map((r) => r.serverRssMB || 0));
        stages.push({ concurrency: c, avgRps, avgP95Ms: avgP95, avgErrorRate: avgErr, peakRssMB: peakRss, stoppedDueToErrors: stopped, runs: perRun });
        if (stopped) break;
      }
      concurrencyByRoute[target.id] = { path: target.path, kind: target.kind, stages };
    }

    const recovery = await runLoadStage(port, '/super-admin', { cookie: saCookie }, 1, 1000, [200], child.pid);

    const routeFailures = routeBaselines.filter((r) => r.errorRate > 0);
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
      concurrencyByRoute,
      recovery,
      allRoutesHealthy: routeFailures.length === 0,
    };

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

    console.log(`[http-benchmark] engine=${dbEngine} node=${process.version} coldStartup=${coldStartupMs}ms`);
    console.table(routeBaselines.map((b) => ({ route: b.routeId, kind: b.kind, rps: b.rps, p50: b.p50Ms, p95: b.p95Ms, p99: b.p99Ms, err: b.errorRate, status: JSON.stringify(b.statusDist) })));
    for (const [id, data] of Object.entries(concurrencyByRoute)) {
      console.log(`\n=== Concurrency: ${id} (${data.kind}) ===`);
      console.table(data.stages.map((s) => ({ c: s.concurrency, avgRps: s.avgRps, avgP95: s.avgP95Ms, err: s.avgErrorRate, peakRssMB: s.peakRssMB, stopped: s.stoppedDueToErrors })));
    }
    console.log(`Saved ${outFile}`);

    if (strictFail && routeFailures.length > 0) {
      console.error('STRICT FAILURE: unexpected HTTP errors/redirects on routes:', routeFailures.map((f) => `${f.routeId} (${JSON.stringify(f.statusDist)})`));
      process.exitCode = 1;
    }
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
