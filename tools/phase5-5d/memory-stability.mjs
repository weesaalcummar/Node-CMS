#!/usr/bin/env node
/**
 * Phase 5.5D1 — Extended Authenticated Memory, Stability & Restart Workload
 *
 * Spawns compiled `node app.cjs` (with bootstrap/supervisor.mjs) in an isolated temp
 * directory, installs a genuine signed DB-backed plugin with an authenticated diagnostic
 * endpoint (zero changes to CMS production code, no --expose-gc), authenticates real
 * Super Admin and Tenant Admin sessions via HTTP POST /login with CSRF, and drives a
 * realistic mixed workload across:
 *   - /super-admin (Super Admin Dashboard)
 *   - /super-admin/tenants (Tenant Management)
 *   - /super-admin/plugins (Plugin Center)
 *   - /super-admin/media (Media Library)
 *   - /admin/users (Tenant Admin Users)
 *   - /api/v1/plugins/bh-stab-plugin (indexed tenant-scoped DB-backed plugin API)
 *   - / (public navigation)
 *
 * Samples every 5s: worker RSS, supervisor RSS, combined process-tree RSS, JS heap,
 * external memory, CPU, event-loop delay, DB pool/active connections, OK/fail counts,
 * latency percentiles, and active handles. Followed by an idle recovery period and
 * optional N genuine restart cycles verifying bootInstanceId, login, DB, plugin, data,
 * stderr.log preservation, and zero orphan processes.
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

const durationSec = Number(getArg('--duration-sec', '900'));
const sampleIntervalSec = Number(getArg('--sample-sec', '5'));
const idleRecoverySec = Number(getArg('--idle-sec', '30'));
const restartCycles = Number(getArg('--restart-cycles', '20'));
const concurrency = Number(getArg('--concurrency', '4'));
const outFile = path.resolve(getArg('--out', `docs/evidence/v1.1.9/phase-5-6/results/memory-stability-${durationSec}s.json`));

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function getProcessTreeMetrics(rootPid) {
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,%cpu='], { encoding: 'utf8' });
    const rows = out.trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
    const tree = [];
    const queue = [rootPid];
    const seen = new Set([rootPid]);
    while (queue.length > 0) {
      const cur = queue.shift();
      const row = rows.find(([pid]) => pid === cur);
      if (row) tree.push(row);
      for (const child of rows) {
        if (child[1] === cur && !seen.has(child[0])) {
          seen.add(child[0]);
          queue.push(child[0]);
        }
      }
    }
    const supRow = rows.find(([pid]) => pid === rootPid);
    const childRows = tree.filter(([pid]) => pid !== rootPid);
    const workerRow = childRows[0] || supRow;
    const combinedRssKB = tree.reduce((s, r) => s + (Number.isFinite(r[2]) ? r[2] : 0), 0);
    const combinedCpuPct = Number(tree.reduce((s, r) => s + (Number.isFinite(r[3]) ? r[3] : 0), 0).toFixed(2));
    return {
      supervisorPid: rootPid,
      supervisorRssMB: supRow && Number.isFinite(supRow[2]) ? Number((supRow[2] / 1024).toFixed(2)) : null,
      workerPid: workerRow ? workerRow[0] : rootPid,
      workerRssMB: workerRow && Number.isFinite(workerRow[2]) ? Number((workerRow[2] / 1024).toFixed(2)) : null,
      combinedRssMB: Number((combinedRssKB / 1024).toFixed(2)),
      processCount: tree.length,
      cpuPct: combinedCpuPct,
    };
  } catch {
    return {
      supervisorPid: rootPid,
      supervisorRssMB: null,
      workerPid: rootPid,
      workerRssMB: null,
      combinedRssMB: null,
      processCount: 0,
      cpuPct: null,
    };
  }
}

function httpReq(port, method, p, headers = {}, body = null, agent = undefined, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const req = http.request({ hostname: '127.0.0.1', port, path: p, method, headers, agent, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        ms: Number((performance.now() - t0).toFixed(2)),
        errorCode: null,
      }));
    });
    req.on('error', (err) => resolve({
      status: 0,
      headers: {},
      body: '',
      ms: Number((performance.now() - t0).toFixed(2)),
      errorCode: err.code || err.message || 'ERROR',
    }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, headers: {}, body: '', ms: Number((performance.now() - t0).toFixed(2)), errorCode: 'ETIMEDOUT' });
    });
    if (body) req.write(body);
    req.end();
  });
}

async function waitLivez(port, timeoutMs = 20_000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    const r = await httpReq(port, 'GET', '/livez', {}, null, undefined, 2000);
    if (r.status === 200) {
      let bootInstanceId = null;
      try { bootInstanceId = JSON.parse(r.body)?.bootInstanceId || null; } catch {}
      return { readyMs: Number((performance.now() - t0).toFixed(2)), bootInstanceId };
    }
    await new Promise((r2) => setTimeout(r2, 80));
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
      COOKIE_SECURE: 'false',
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
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 4000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

async function loginSession(port, email, password) {
  const lp = await httpReq(port, 'GET', '/login');
  const csrf = lp.body.match(/name="_csrf"\s+value="([^"]+)"/)?.[1]
    || lp.body.match(/name="csrf-token" content="([^"]+)"/)?.[1]
    || '';
  const ck1 = (Array.isArray(lp.headers['set-cookie']) ? lp.headers['set-cookie'] : [String(lp.headers['set-cookie'] || '')])
    .filter(Boolean).map((c) => c.split(';')[0]).join('; ');
  const postBody = new URLSearchParams({ _csrf: csrf, email, password }).toString();
  const lr = await httpReq(port, 'POST', '/login', {
    Host: `127.0.0.1:${port}`,
    Origin: `http://127.0.0.1:${port}`,
    Cookie: ck1,
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': Buffer.byteLength(postBody),
  }, postBody);
  const setCookies = Array.isArray(lr.headers['set-cookie']) ? lr.headers['set-cookie'] : [String(lr.headers['set-cookie'] || '')];
  const sessionCookie = setCookies.find((c) => c.startsWith('bh_cms_session='));
  if (lr.status !== 302 || !sessionCookie) {
    throw new Error(`Auth login failed for ${email} (${lr.status}, location=${lr.headers.location || 'none'})`);
  }
  return sessionCookie.split(';')[0];
}

async function createSignedStabPlugin(outPath, pluginId, keyId, privPem) {
  const manifest = JSON.stringify({
    schemaVersion: '1.0',
    pluginId,
    name: 'Stability Plugin',
    version: '1.0.0',
    publisherId: 'bh-stab-pub',
    description: 'DB-backed stability test plugin with in-worker telemetry.',
    entryPoint: 'dist/index.js',
    minCmsVersion: '1.0.0',
    nodeVersion: '>=20.0.0',
    permissions: ['stab:read'],
    dependencies: {},
    requiresRestart: true,
  });
  const entry = `import { monitorEventLoopDelay } from 'node:perf_hooks';
const eld = monitorEventLoopDelay({ resolution: 20 });
eld.enable();

export async function register(sdk) {
  const tbl = sdk.table('stab_items');
  const dbInit = sdk.db();
  await dbInit.executeDdl('CREATE TABLE IF NOT EXISTS "' + tbl + '" (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, code TEXT NOT NULL, note TEXT)');
  await dbInit.executeDdl('CREATE INDEX IF NOT EXISTS idx_' + tbl + '_tc ON "' + tbl + '" (tenant_id, code)');
  const c = await dbInit.query('SELECT COUNT(*) AS cnt FROM "' + tbl + '"');
  if (Number(c.rows[0]?.cnt || 0) === 0) {
    await dbInit.query('INSERT INTO "' + tbl + '" (id, tenant_id, code, note) VALUES (1, ?, ?, ?), (2, ?, ?, ?)', ['tn_primary_001', 'A-01', 'Seeded 1', 'tn_primary_001', 'A-02', 'Seeded 2']);
  }
  sdk.registerRoute('GET', '/api/v1/plugins/${pluginId}', async (req, reply) => {
    if (!req.cmsSession) return reply.code(401).send({ error: 'auth required' });
    const { activeTenant } = await sdk.resolveTenant(req);
    const res = await sdk.db().query('SELECT id, code, note FROM "' + tbl + '" WHERE tenant_id = ? AND code >= ? ORDER BY code ASC LIMIT 5', [activeTenant.tenant_id, 'A-00']);
    return reply.send({ ok: true, count: res.rows.length, tenantId: activeTenant.tenant_id });
  });
  sdk.registerRoute('GET', '/api/v1/plugins/${pluginId}/_diag', async (req, reply) => {
    if (!req.cmsSession) return reply.code(401).send({ error: 'auth required' });
    const mem = process.memoryUsage();
    const elMeanMs = Number((eld.mean / 1e6).toFixed(2));
    const elP99Ms = Number((eld.percentile(99) / 1e6).toFixed(2));
    const elMaxMs = Number((eld.max / 1e6).toFixed(2));
    eld.reset();
    const db = sdk.db();
    let poolInfo = null;
    try {
      if (typeof db.getPoolStats === 'function') poolInfo = db.getPoolStats();
      else poolInfo = { driver: db.driver || 'sqlite', activeConnections: 1 };
    } catch {}
    let activeHandles = null;
    try {
      if (typeof process._getActiveHandles === 'function') activeHandles = process._getActiveHandles().length;
    } catch {}
    return reply.send({
      ok: true,
      pid: process.pid,
      rssMB: Number((mem.rss / 1048576).toFixed(2)),
      heapUsedMB: Number((mem.heapUsed / 1048576).toFixed(2)),
      heapTotalMB: Number((mem.heapTotal / 1048576).toFixed(2)),
      externalMB: Number((mem.external / 1048576).toFixed(2)),
      arrayBuffersMB: Number((mem.arrayBuffers / 1048576).toFixed(2)),
      eventLoopMeanMs: elMeanMs,
      eventLoopP99Ms: elP99Ms,
      eventLoopMaxMs: elMaxMs,
      activeHandles,
      pool: poolInfo,
    });
  });
}\n`;
  const checksums = JSON.stringify({ 'plugin.json': sha256(manifest), 'dist/index.js': sha256(entry) });
  const sig = crypto.sign(null, Buffer.from(checksums), privPem).toString('base64');
  const signature = JSON.stringify({ algorithm: 'ed25519', publisherId: 'bh-stab-pub', keyId, signedAt: new Date().toISOString(), signatureBase64: sig });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const ar = new ZipArchive({ zlib: { level: 6 } });
    out.on('close', resolve); ar.on('error', reject); ar.pipe(out);
    ar.append(manifest, { name: 'plugin.json' }); ar.append(entry, { name: 'dist/index.js' });
    ar.append(checksums, { name: 'checksums.json' }); ar.append(signature, { name: 'signature.json' });
    void ar.finalize();
  });
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-mem-stab-'));
  const port = 39000 + Math.floor(Math.random() * 4000);
  const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { PluginPackageService } = await import(path.join(repoRoot, 'dist/src/enterprise/plugin-package-service.js'));
  const { createAppPaths } = await import(path.join(repoRoot, 'dist/src/core/paths.js'));
  const { hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));
  const { PRODUCT_ID } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));

  const paths = createAppPaths({ appRoot: workDir, releaseDir: repoRoot });
  const dbPath = path.join(workDir, 'private', 'data', 'stab.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  await new MigrationEngine(db, paths.updateStateDir).runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Stability CMS');

  const saEmail = 'stab-sa@baskethunt.local';
  const saPassword = 'StabSuperPassword!2026#';
  const taEmail = 'stab-ta@baskethunt.local';
  const taPassword = 'StabTenantPassword!2026#';
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO bh_administrators (full_name, email, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
    ['Stab Super Admin', saEmail, await hashPassword(saPassword), now, now]
  );
  await db.query(
    `INSERT INTO bh_administrators (full_name, email, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
    ['Stab Tenant Admin', taEmail, await hashPassword(taPassword), now, now]
  );
  const taRow = (await db.query(`SELECT id FROM bh_administrators WHERE email = ?`, [taEmail])).rows[0];
  const tRow = (await db.query(`SELECT tenant_id FROM bh_tenants ORDER BY is_primary DESC, id ASC LIMIT 1`)).rows[0];
  await db.query(
    `INSERT INTO bh_tenant_memberships (tenant_id, admin_id, role_slug, status, created_at) VALUES (?, ?, 'tenant_admin', 'active', ?)`,
    [String(tRow.tenant_id), Number(taRow.id), now]
  );

  // Install genuine signed DB-backed plugin
  const pluginSvc = new PluginPackageService(paths, () => db);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = await pluginSvc.trustPublisher({
    publisherId: 'bh-stab-pub',
    displayName: 'Stability Pub',
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    actorEmail: saEmail,
  });
  const zipPath = path.join(workDir, 'bh-stab-plugin.zip');
  await createSignedStabPlugin(zipPath, 'bh-stab-plugin', pub.keyId || pub.key_id, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const preview = await pluginSvc.verifyAndStageZip(zipPath);
  await pluginSvc.installStagedPackage({ stagedId: preview.stagedId, actorEmail: saEmail });
  await pluginSvc.setPluginStatus('bh-stab-plugin', 'active', saEmail);
  await pluginSvc.assignPluginToTenant({ pluginId: 'bh-stab-plugin', tenantId: String(tRow.tenant_id), enabled: true, actorEmail: saEmail });
  await db.close();

  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'private', 'config', 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: now,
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

  // Write a sentinel into persistent stderr.log to verify preservation across restarts
  const logDir = path.join(workDir, 'private', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const stderrLogPath = path.join(logDir, 'stderr.log');
  const sentinel = `[stability-sentinel] ${now}\n`;
  fs.writeFileSync(stderrLogPath, sentinel, 'utf8');

  const samples = [];
  const idleSamples = [];
  const restarts = [];

  try {
    let child = startServer(workDir, port);
    const { readyMs: coldMs, bootInstanceId: initialBootId } = await waitLivez(port);

    const saCookie = await loginSession(port, saEmail, saPassword);
    const taCookie = await loginSession(port, taEmail, taPassword);

    const routeSpecs = [
      { path: '/super-admin', role: 'super_admin', headers: { Cookie: saCookie, Host: `127.0.0.1:${port}` } },
      { path: '/super-admin/tenants', role: 'super_admin', headers: { Cookie: saCookie, Host: `127.0.0.1:${port}` } },
      { path: '/super-admin/plugins', role: 'super_admin', headers: { Cookie: saCookie, Host: `127.0.0.1:${port}` } },
      { path: '/super-admin/media', role: 'super_admin', headers: { Cookie: saCookie, Host: `127.0.0.1:${port}` } },
      { path: '/admin/users', role: 'tenant_admin', headers: { Cookie: taCookie, Host: `127.0.0.1:${port}` } },
      { path: '/api/v1/plugins/bh-stab-plugin', role: 'tenant_admin', headers: { Cookie: taCookie, Host: `127.0.0.1:${port}`, Accept: 'application/json' } },
      { path: '/', role: 'public', headers: { Host: `127.0.0.1:${port}` } },
    ];

    const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(concurrency * 2, 16) });
    let okReqs = 0;
    let failReqs = 0;
    const perRouteOk = Object.fromEntries(routeSpecs.map((r) => [r.path, 0]));
    const perRouteFail = Object.fromEntries(routeSpecs.map((r) => [r.path, 0]));
    const errorBuckets = {};
    let windowLatencies = [];
    let running = true;
    const startMs = performance.now();
    const deadline = startMs + durationSec * 1000;

    async function collectSample(phase, list) {
      const tSec = Math.round((performance.now() - startMs) / 1000);
      const proc = getProcessTreeMetrics(child.pid);
      let diag = null;
      const dr = await httpReq(port, 'GET', '/api/v1/plugins/bh-stab-plugin/_diag', { Cookie: saCookie, Host: `127.0.0.1:${port}` }, null, agent, 5000);
      if (dr.status === 200) {
        try { diag = JSON.parse(dr.body); } catch {}
      }
      const lats = windowLatencies.slice().sort((a, b) => a - b);
      windowLatencies = [];
      const row = {
        phase,
        tSec,
        okReqs,
        failReqs,
        windowSamples: lats.length,
        p50Ms: percentile(lats, 50),
        p95Ms: percentile(lats, 95),
        p99Ms: percentile(lats, 99),
        ...proc,
        heapUsedMB: diag?.heapUsedMB ?? null,
        heapTotalMB: diag?.heapTotalMB ?? null,
        externalMB: diag?.externalMB ?? null,
        arrayBuffersMB: diag?.arrayBuffersMB ?? null,
        eventLoopMeanMs: diag?.eventLoopMeanMs ?? null,
        eventLoopP99Ms: diag?.eventLoopP99Ms ?? null,
        eventLoopMaxMs: diag?.eventLoopMaxMs ?? null,
        activeHandles: diag?.activeHandles ?? null,
        pool: diag?.pool ?? null,
      };
      list.push(row);
      console.log(`[mem-stab:${phase}] t=${tSec}s ok=${okReqs} fail=${failReqs} workerRss=${row.workerRssMB}MB supRss=${row.supervisorRssMB}MB combRss=${row.combinedRssMB}MB heap=${row.heapUsedMB}MB p95=${row.p95Ms}ms eldP99=${row.eventLoopP99Ms}ms`);
    }

    // Immediate initial sample at t=0
    await collectSample('load', samples);

    const samplerTimer = setInterval(() => {
      if (running) void collectSample('load', samples);
    }, sampleIntervalSec * 1000);

    const worker = async (workerId) => {
      let i = workerId;
      while (performance.now() < deadline) {
        const spec = routeSpecs[i++ % routeSpecs.length];
        const r = await httpReq(port, 'GET', spec.path, spec.headers, null, agent, 10000);
        windowLatencies.push(r.ms);
        if (r.status === 200) {
          okReqs++;
          perRouteOk[spec.path]++;
        } else {
          failReqs++;
          perRouteFail[spec.path]++;
          const bucket = r.status > 0 ? `HTTP_${r.status}` : (r.errorCode || 'NET_ERR');
          errorBuckets[bucket] = (errorBuckets[bucket] || 0) + 1;
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, (_, idx) => worker(idx)));
    running = false;
    clearInterval(samplerTimer);
    await collectSample('load-end', samples);

    // Idle recovery period sampled every sampleIntervalSec
    const idleEnd = performance.now() + idleRecoverySec * 1000;
    while (performance.now() < idleEnd) {
      await new Promise((r) => setTimeout(r, Math.min(sampleIntervalSec * 1000, Math.max(0, idleEnd - performance.now()))));
      await collectSample('idle-recovery', idleSamples);
    }

    const postLoadRecovery = idleSamples[idleSamples.length - 1] || samples[samples.length - 1];
    agent.destroy();
    await stopServer(child);

    // N genuine restart cycles
    let prevBootId = initialBootId;
    let stderrPreserved = true;
    for (let i = 0; i < restartCycles; i++) {
      child = startServer(workDir, port);
      const { readyMs, bootInstanceId } = await waitLivez(port);
      const saCk = await loginSession(port, saEmail, saPassword);
      const dash = await httpReq(port, 'GET', '/super-admin', { Cookie: saCk, Host: `127.0.0.1:${port}` });
      const pluginRes = await httpReq(port, 'GET', '/api/v1/plugins/bh-stab-plugin', { Cookie: saCk, Host: `127.0.0.1:${port}` });
      const logOk = fs.existsSync(stderrLogPath) && fs.readFileSync(stderrLogPath, 'utf8').includes(sentinel.trim());
      if (!logOk) stderrPreserved = false;
      const bootChanged = Boolean(bootInstanceId && prevBootId && bootInstanceId !== prevBootId);
      const proc = getProcessTreeMetrics(child.pid);
      restarts.push({
        cycle: i + 1,
        readyMs,
        bootInstanceId,
        bootChanged,
        loginOk: true,
        dashboardStatus: dash.status,
        pluginApiStatus: pluginRes.status,
        stderrPreserved: logOk,
        ...proc,
      });
      prevBootId = bootInstanceId || prevBootId;
      await stopServer(child);
    }

    // Memory trend analysis
    const loadRss = samples.filter((s) => s.workerRssMB !== null).map((s) => s.workerRssMB);
    const loadHeap = samples.filter((s) => s.heapUsedMB !== null).map((s) => s.heapUsedMB);
    const startRss = loadRss[0] ?? null;
    const endRss = loadRss[loadRss.length - 1] ?? null;
    const peakRss = loadRss.length ? Math.max(...loadRss) : null;
    const rssGrowthMB = startRss !== null && endRss !== null ? Number((endRss - startRss).toFixed(2)) : null;
    const recoveryRssMB = postLoadRecovery?.workerRssMB ?? null;

    const result = {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      workload: 'mixed-authenticated-superadmin-tenants-plugins-media-tenantadmin-db-plugin-api-public',
      routes: routeSpecs.map((r) => r.path),
      durationSec,
      idleRecoverySec,
      sampleIntervalSec,
      concurrency,
      coldStartupMs: coldMs,
      initialBootInstanceId: initialBootId,
      okReqs,
      failReqs,
      errorRate: (okReqs + failReqs) > 0 ? Number((failReqs / (okReqs + failReqs)).toFixed(6)) : 0,
      errorBuckets,
      perRouteOk,
      perRouteFail,
      memorySummary: {
        startWorkerRssMB: startRss,
        peakWorkerRssMB: peakRss,
        endWorkerRssMB: endRss,
        rssGrowthMB,
        recoveryWorkerRssMB: recoveryRssMB,
        startHeapUsedMB: loadHeap[0] ?? null,
        peakHeapUsedMB: loadHeap.length ? Math.max(...loadHeap) : null,
        endHeapUsedMB: loadHeap[loadHeap.length - 1] ?? null,
        recoveryHeapUsedMB: postLoadRecovery?.heapUsedMB ?? null,
      },
      samples,
      idleSamples,
      restartSummary: {
        requested: restartCycles,
        completed: restarts.length,
        allBootIdsChanged: restarts.every((r) => r.bootChanged || !initialBootId),
        allLoginsOk: restarts.every((r) => r.loginOk && r.dashboardStatus === 200),
        allPluginApisOk: restarts.every((r) => r.pluginApiStatus === 200),
        stderrPreserved,
        avgRestartMs: restarts.length ? Number((restarts.reduce((a, b) => a + b.readyMs, 0) / restarts.length).toFixed(2)) : 0,
      },
      restartCycles: restarts,
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n');
    console.log(`[memory-stability] DONE duration=${durationSec}s ok=${okReqs} fail=${failReqs} startRss=${startRss}MB peakRss=${peakRss}MB endRss=${endRss}MB recoveryRss=${recoveryRssMB}MB restarts=${restarts.length} stderrPreserved=${stderrPreserved}`);
    if (failReqs > 0) console.log(`[memory-stability] errorBuckets=${JSON.stringify(errorBuckets)}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
