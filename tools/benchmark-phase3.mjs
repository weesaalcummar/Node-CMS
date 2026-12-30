#!/usr/bin/env node
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const requestsPerRoute = Number(process.env.BENCH_REQUESTS || '30');

const repoRoot = process.cwd();
const { createCmsApp } = await import(pathToFileURL(path.join(repoRoot, 'dist/src/core/app-factory.js')).href);

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-bench-phase3-'));
for (const dir of ['views', 'public', 'migrations', 'bootstrap', 'scripts', 'deploy']) {
  const srcDir = path.join(repoRoot, dir);
  if (fs.existsSync(srcDir)) fs.cpSync(srcDir, path.join(workDir, dir), { recursive: true });
}

const mariadbUrl = process.env.TEST_MARIADB_URL || '';
let dbInput = { driver: 'sqlite', prefix: 'bh_' };
if (mariadbUrl) {
  const u = new URL(mariadbUrl);
  dbInput = {
    driver: 'mariadb',
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username || 'root'),
    password: decodeURIComponent(u.password || ''),
    database: u.pathname.replace(/^\//, '') || 'baskethunt_test',
    prefix: `bhb${String(Date.now()).slice(-4)}_`,
  };
} else {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
}
process.env.BH_DISABLE_IMAGE_BACKFILL = 'true';
process.env.BH_DISABLE_AUTO_UPDATER = 'true';

const { app, ctx } = await createCmsApp({ appRoot: workDir, consoleLogging: false });

await ctx.installerService.executeInstall({
  db: dbInput,
  site: { siteName: 'BasketHunt Benchmark CMS', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
  admin: { fullName: 'Bench Admin', email: 'bench@baskethunt.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
});

const db = ctx.dbManager.get();
const nowIso = new Date().toISOString();
for (let i = 1; i <= 5; i++) {
  await db
    .query(
      `INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, is_primary, contact_email, created_at, updated_at) VALUES (?, ?, ?, 'active', 0, ?, ?, ?)`,
      [`tenant-bench-${i}`, `Benchmark Tenant ${i}`, `bench-tenant-${i}`, `t${i}@baskethunt.test`, nowIso, nowIso]
    )
    .catch(() => {});
}
for (let i = 1; i <= 50; i++) {
  await db
    .query(
      `INSERT INTO ${db.table('audit_logs')} (actor_id, actor_email, action, target_type, target_id, details_json, ip_address, created_at) VALUES (1, 'bench@baskethunt.test', 'benchmark.seed', 'system', ?, '{}', '127.0.0.1', ?)`,
      [String(i), nowIso]
    )
    .catch(() => {});
}

// Per-request SQL instrumentation
const als = new AsyncLocalStorage();
const origQuery = db.query.bind(db);
db.query = async function profiledQuery(sql, params = []) {
  const store = als.getStore();
  const t0 = performance.now();
  try {
    return await origQuery(sql, params);
  } finally {
    const dt = performance.now() - t0;
    if (store) {
      store.sqlCount += 1;
      store.dbMs += dt;
      const sig = `${String(sql).replace(/\s+/g, ' ').trim()}::${JSON.stringify(params || [])}`;
      if (store.seen.has(sig)) store.dupSqlCount += 1;
      else store.seen.add(sig);
    }
  }
};

const reqMetrics = [];
app.addHook('onRequest', async (req) => {
  const stats = { sqlCount: 0, dupSqlCount: 0, dbMs: 0, seen: new Set(), start: performance.now() };
  req._profStats = stats;
  als.enterWith(stats);
});
app.addHook('onResponse', async (req, reply) => {
  const stats = req._profStats;
  if (stats && req.headers['x-prof-route']) {
    reqMetrics.push({
      route: String(req.headers['x-prof-route']),
      status: reply.statusCode,
      sqlCount: stats.sqlCount,
      dupSqlCount: stats.dupSqlCount,
      dbMs: Math.round(stats.dbMs * 100) / 100,
      serverMs: Math.round((performance.now() - stats.start) * 100) / 100,
    });
  }
});

const address = await app.listen({ port: 0, host: '127.0.0.1' });
const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'benchmark-phase3' });
const cookie = `bh_cms_session=${session.rawToken}`;

const routes = [
  { name: 'Public Homepage', path: '/', auth: false },
  { name: 'Login', path: '/login', auth: false },
  { name: 'Super Admin Dashboard', path: '/super-admin', auth: true },
  { name: 'Tenant Admin Dashboard', path: '/admin/users', auth: true },
  { name: 'Organization Profile', path: '/super-admin/organization-profile', auth: true },
  { name: 'Operating Mode', path: '/super-admin/operating-mode', auth: true },
  { name: 'Update Center', path: '/super-admin/updates', auth: true },
  { name: 'Migration Center', path: '/super-admin/migrations', auth: true },
  { name: 'Plugin Center', path: '/super-admin/plugins', auth: true },
  { name: 'Module Center', path: '/super-admin/modules', auth: true },
  { name: 'Accounts and OIDC', path: '/super-admin/modules/identity', auth: true },
  { name: 'Communication Center', path: '/super-admin/modules/communication', auth: true },
  { name: 'Storage Management', path: '/super-admin/modules/storage', auth: true },
  { name: 'Media Library', path: '/super-admin/media', auth: true },
  { name: 'Design and Branding', path: '/super-admin/design', auth: true },
  { name: 'Activity and Audit Logs', path: '/super-admin/audit', auth: true },
  { name: 'Platform Settings', path: '/super-admin/settings', auth: true },
];

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

const results = [];
try {
  for (const r of routes) {
    // Cold request — measure TTFB BEFORE reading response body
    reqMetrics.length = 0;
    const tCold = performance.now();
    const coldRes = await fetch(`${address}${r.path}`, {
      headers: { ...(r.auth ? { cookie } : {}), 'x-prof-route': r.name },
      redirect: 'manual',
    });
    const ttfbColdMs = Math.round((performance.now() - tCold) * 100) / 100;
    const tColdDl = performance.now();
    const coldBuf = Buffer.from(await coldRes.arrayBuffer());
    const downloadColdMs = Math.round((performance.now() - tColdDl) * 100) / 100;

    // Warm requests — measure TTFB BEFORE reading response body, download time separately
    reqMetrics.length = 0;
    const ttfbs = [];
    const downloads = [];
    let htmlBytes = coldBuf.length;
    let lastStatus = coldRes.status;
    for (let i = 0; i < requestsPerRoute; i++) {
      const t0 = performance.now();
      const res = await fetch(`${address}${r.path}`, {
        headers: { ...(r.auth ? { cookie } : {}), 'x-prof-route': r.name },
        redirect: 'manual',
      });
      const ttfb = performance.now() - t0;
      const tDl = performance.now();
      const buf = Buffer.from(await res.arrayBuffer());
      const dl = performance.now() - tDl;
      ttfbs.push(ttfb);
      downloads.push(dl);
      htmlBytes = buf.length;
      lastStatus = res.status;
    }

    const sqlCounts = reqMetrics.map((m) => m.sqlCount);
    const dupCounts = reqMetrics.map((m) => m.dupSqlCount);
    const dbTimes = reqMetrics.map((m) => m.dbMs);
    const srvTimes = reqMetrics.map((m) => m.serverMs);

    results.push({
      name: r.name,
      path: r.path,
      status: lastStatus,
      sqlMedian: percentile(sqlCounts, 50),
      dupSqlMedian: percentile(dupCounts, 50),
      dbMsMedian: percentile(dbTimes, 50),
      dbMsP95: percentile(dbTimes, 95),
      serverMsMedian: percentile(srvTimes, 50),
      serverMsP95: percentile(srvTimes, 95),
      ttfbColdMs,
      downloadColdMs,
      ttfbMedian: percentile(ttfbs, 50),
      ttfbP95: percentile(ttfbs, 95),
      downloadMsMedian: percentile(downloads, 50),
      downloadMsP95: percentile(downloads, 95),
      htmlBytes,
    });
  }
} finally {
  await app.close();
  fs.rmSync(workDir, { recursive: true, force: true });
}

const payload = {
  driver: dbInput.driver,
  nodeVersion: process.version,
  requestsPerRoute,
  timestamp: new Date().toISOString(),
  routes: results,
};

if (outPath) {
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(outPath), JSON.stringify(payload, null, 2));
}

console.log(`Benchmark complete (${dbInput.driver}, ${process.version}, ${requestsPerRoute} warm reqs/route):`);
console.table(
  results.map((r) => ({
    Route: r.name,
    Status: r.status,
    SQL: r.sqlMedian,
    DupSQL: r.dupSqlMedian,
    'DB(ms)': r.dbMsMedian,
    'Cold(ms)': r.ttfbColdMs,
    'TTFB(ms)': r.ttfbMedian,
    'TTFBp95(ms)': r.ttfbP95,
    HTMLBytes: r.htmlBytes,
  }))
);
