#!/usr/bin/env node
/**
 * Phase 5.5D — Sustained Authenticated Memory & Restart Stability Workload
 *
 * Spawns compiled `node app.cjs` in an isolated temp directory, installs a genuine signed
 * DB-backed plugin, authenticates via real HTTP POST /login with CSRF + session cookie,
 * and exercises a realistic mixed authenticated workload:
 *   - /super-admin (authenticated dashboard)
 *   - /super-admin/tenants (tenant listing)
 *   - /admin/users (tenant admin dashboard)
 *   - /api/v1/plugins/bh-stab-plugin (indexed tenant-scoped DB read)
 *   - /login & / (normal public navigation)
 *
 * Measures supervisor RSS, child worker RSS (when spawned separately), error rates,
 * post-load recovery RSS, and N genuine restart cycles.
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

const durationSec = Number(getArg('--duration-sec', '30'));
const sampleIntervalSec = Number(getArg('--sample-sec', '5'));
const restartCycles = Number(getArg('--restart-cycles', '10'));
const outFile = path.resolve(getArg('--out', 'docs/evidence/v1.1.9/phase-5-5d/memory-stability.json'));

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getProcessTreeRssMB(rootPid) {
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,ppid=,rss='], { encoding: 'utf8' });
    const rows = out.trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
    const supRow = rows.find(([pid]) => pid === rootPid);
    const childRow = rows.find(([, ppid]) => ppid === rootPid);
    return {
      supervisorRssMB: supRow && Number.isFinite(supRow[2]) ? Number((supRow[2] / 1024).toFixed(2)) : null,
      workerPid: childRow ? childRow[0] : rootPid,
      workerRssMB: childRow && Number.isFinite(childRow[2]) ? Number((childRow[2] / 1024).toFixed(2)) : (supRow && Number.isFinite(supRow[2]) ? Number((supRow[2] / 1024).toFixed(2)) : null),
    };
  } catch {
    return { supervisorRssMB: null, workerPid: rootPid, workerRssMB: null };
  }
}

function httpReq(port, method, p, headers = {}, body = null, agent = undefined) {
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: p, method, headers, agent, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', () => resolve({ status: 0, headers: {}, body: '' }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, headers: {}, body: '' }); });
    if (body) req.write(body);
    req.end();
  });
}

async function waitLivez(port, timeoutMs = 15_000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if ((await httpReq(port, 'GET', '/livez')).status === 200) return Number((performance.now() - t0).toFixed(2));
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
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

async function createSignedStabPlugin(outPath, pluginId, keyId, privPem) {
  const manifest = JSON.stringify({
    schemaVersion: '1.0', pluginId, name: 'Stability Plugin', version: '1.0.0',
    publisherId: 'bh-stab-pub', description: 'DB-backed stability test plugin.',
    entryPoint: 'dist/index.js', minCmsVersion: '1.0.0', nodeVersion: '>=20.0.0',
    permissions: ['stab:read'], dependencies: {}, requiresRestart: true,
  });
  const entry = `export async function register(sdk) {
  const tbl = sdk.table('stab_items');
  const dbInit = sdk.db();
  await dbInit.executeDdl('CREATE TABLE IF NOT EXISTS "' + tbl + '" (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, code TEXT NOT NULL)');
  await dbInit.executeDdl('CREATE INDEX IF NOT EXISTS idx_' + tbl + '_tc ON "' + tbl + '" (tenant_id, code)');
  const c = await dbInit.query('SELECT COUNT(*) AS cnt FROM "' + tbl + '"');
  if (Number(c.rows[0]?.cnt || 0) === 0) {
    await dbInit.query('INSERT INTO "' + tbl + '" (id, tenant_id, code) VALUES (1, ?, ?), (2, ?, ?)', ['tn_primary_001', 'A-01', 'tn_primary_001', 'A-02']);
  }
  sdk.registerRoute('GET', '/api/v1/plugins/${pluginId}', async (req, reply) => {
    if (!req.cmsSession) return reply.code(401).send({ error: 'auth required' });
    const { activeTenant } = await sdk.resolveTenant(req);
    const res = await sdk.db().query('SELECT id, code FROM "' + tbl + '" WHERE tenant_id = ? LIMIT 5', [activeTenant.tenant_id]);
    return reply.send({ ok: true, count: res.rows.length });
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

  const email = 'stab@baskethunt.local';
  const password = 'StabPassword!2026#';
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO bh_administrators (full_name, email, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
    ['Stab Admin', email, await hashPassword(password), now, now]
  );

  // Install genuine signed DB-backed plugin
  const pluginSvc = new PluginPackageService(paths, () => db);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = await pluginSvc.trustPublisher({
    publisherId: 'bh-stab-pub', displayName: 'Stability Pub',
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), actorEmail: email,
  });
  const zipPath = path.join(workDir, 'bh-stab-plugin.zip');
  await createSignedStabPlugin(zipPath, 'bh-stab-plugin', pub.keyId || pub.key_id, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const preview = await pluginSvc.verifyAndStageZip(zipPath);
  await pluginSvc.installStagedPackage({ stagedId: preview.stagedId, actorEmail: email });
  await pluginSvc.setPluginStatus('bh-stab-plugin', 'active', email);
  await db.close();

  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'private', 'config', 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID, installed: true, installedAt: now, installationId: 'stab-install',
      version: '1.1.8', siteName: 'Stability CMS', siteUrl: `http://127.0.0.1:${port}`,
      adminPath: '/super-admin', timezone: 'UTC', language: 'en', backupRetentionCount: 1,
      logLevel: 'error', sessionSecret: crypto.randomBytes(32).toString('hex'),
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath },
    }),
    'utf8'
  );

  const samples = [];
  const restarts = [];
  const routes = ['/super-admin', '/super-admin/tenants', '/admin/users', '/api/v1/plugins/bh-stab-plugin', '/login', '/'];

  try {
    let child = startServer(workDir, port);
    const coldMs = await waitLivez(port);

    // Real authenticated login with CSRF
    const lp = await httpReq(port, 'GET', '/login');
    const csrf = lp.body.match(/name="csrf-token" content="([^"]+)"/)?.[1] || '';
    const ck1 = (Array.isArray(lp.headers['set-cookie']) ? lp.headers['set-cookie'] : [String(lp.headers['set-cookie'] || '')]).map((c) => c.split(';')[0]).join('; ');
    const lr = await httpReq(port, 'POST', '/login', {
      Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: ck1,
      'Content-Type': 'application/x-www-form-urlencoded',
    }, new URLSearchParams({ _csrf: csrf, email, password }).toString());
    if (lr.status !== 302) throw new Error(`Auth login failed (${lr.status})`);
    const sessionCookie = (Array.isArray(lr.headers['set-cookie']) ? lr.headers['set-cookie'] : [String(lr.headers['set-cookie'] || '')]).map((c) => c.split(';')[0]).join('; ');

    const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
    let okReqs = 0;
    let failReqs = 0;
    const perRouteOk = Object.fromEntries(routes.map((r) => [r, 0]));
    const deadline = performance.now() + durationSec * 1000;
    let nextSample = performance.now();

    const worker = async () => {
      let i = 0;
      while (performance.now() < deadline) {
        const route = routes[i++ % routes.length];
        const r = await httpReq(port, 'GET', route, { Cookie: sessionCookie, Host: `127.0.0.1:${port}` }, null, agent);
        if (r.status === 200) { okReqs++; perRouteOk[route]++; } else failReqs++;
        if (performance.now() >= nextSample) {
          nextSample = performance.now() + sampleIntervalSec * 1000;
          samples.push({ tSec: Math.round((durationSec * 1000 - (deadline - performance.now())) / 1000), okReqs, failReqs, ...getProcessTreeRssMB(child.pid) });
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);

    // Recovery check after load settles
    await new Promise((r) => setTimeout(r, 2000));
    const postLoadRecovery = getProcessTreeRssMB(child.pid);
    agent.destroy();
    await stopServer(child);

    for (let i = 0; i < restartCycles; i++) {
      child = startServer(workDir, port);
      const readyMs = await waitLivez(port);
      restarts.push({ cycle: i + 1, readyMs, ...getProcessTreeRssMB(child.pid) });
      await stopServer(child);
    }

    const result = {
      generatedAt: new Date().toISOString(),
      workload: 'mixed-authenticated-dashboard-tenants-plugin-db-api',
      routes,
      durationSec,
      coldStartupMs: coldMs,
      okReqs,
      failReqs,
      perRouteOk,
      samples,
      postLoadRecovery,
      restartCycles: restarts,
      avgRestartMs: Number((restarts.reduce((a, b) => a + b.readyMs, 0) / Math.max(1, restarts.length)).toFixed(2)),
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n');
    console.log(`[memory-stability] duration=${durationSec}s ok=${okReqs} fail=${failReqs} postLoadRss=${postLoadRecovery.workerRssMB}MB avgRestart=${result.avgRestartMs}ms`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
