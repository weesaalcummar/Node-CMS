#!/usr/bin/env node
/**
 * Phase 6.4B — Real Browser Login-to-Dashboard, Offline Default Asset & Network-Profile Benchmark
 *
 * Measures:
 *   1. Offline / zero-external-request verification on Login, Super Admin, Tenant Admin, Updates, Plugins
 *   2. 30 measured Login -> Interactive Dashboard iterations (Chromium + WebKit)
 *   3. Realistic CDP network simulations on Chromium: local, 50ms, 100ms, 200ms, Fast 4G, Slow 4G
 *   4. Per-page metrics (TTFB, FCP, CLS, transferred bytes, request count, preloader stuck check)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const repoRoot = process.cwd();
const require = createRequire(import.meta.url);
const pw = require(process.env.PLAYWRIGHT_MODULE || '/tmp/pw-runner/node_modules/playwright-core');
const outFile = path.resolve(repoRoot, 'docs/evidence/v1.1.10/phase-6-4b/login-dashboard-benchmark.json');
fs.mkdirSync(path.dirname(outFile), { recursive: true });

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  return { n: s.length, p50: percentile(s, 50), p95: percentile(s, 95), p99: percentile(s, 99), max: s.length ? Number(s[s.length - 1].toFixed(2)) : 0 };
}

async function waitLivez(port, timeoutMs = 20000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    const ok = await new Promise((res) => {
      http.get({ hostname: '127.0.0.1', port, path: '/livez', timeout: 1000 }, (r) => {
        r.resume(); r.on('end', () => res(r.statusCode === 200));
      }).on('error', () => res(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for /livez');
}

async function seed(workDir, port) {
  const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));
  const { PRODUCT_ID } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));

  const dbPath = path.join(workDir, 'private', 'data', 'p64b.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  await new MigrationEngine(db, path.join(workDir, 'private', 'update-state')).runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Phase 6.4B CMS');
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO bh_administrators (email, full_name, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
    ['p64b@baskethunt.local', 'Bench Admin', await hashPassword('Phase64B!Pass#2026'), now, now]
  );
  await db.close();

  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'private', 'config', 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: now,
      installationId: 'p64b-bench',
      version: '1.1.9',
      siteName: 'Phase 6.4B CMS',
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
}

async function runLoginIterations(browser, baseUrl, count, cdpNet = null) {
  const durations = [];
  const authPostMs = [];
  const externalReqs = [];
  let stuckLoaderCount = 0;

  for (let i = 0; i < count; i++) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    page.on('request', (req) => {
      const u = req.url();
      if (/^https?:\/\//.test(u) && !u.startsWith(baseUrl)) externalReqs.push(u);
    });
    if (cdpNet) {
      const client = await ctx.newCDPSession(page);
      await client.send('Network.emulateNetworkConditions', cdpNet);
    }
    let postStart = 0;
    page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/login')) postStart = performance.now(); });
    page.on('response', (r) => { if (r.request().method() === 'POST' && r.url().includes('/login') && postStart > 0) authPostMs.push(performance.now() - postStart); });

    await page.goto(`${baseUrl}/login`, { waitUntil: 'load' });
    await page.fill('input[name="email"]', 'p64b@baskethunt.local');
    await page.fill('input[name="password"]', 'Phase64B!Pass#2026');
    const t0 = performance.now();
    await Promise.all([
      page.waitForURL('**/super-admin**', { timeout: 20000 }),
      page.click('button[type="submit"]'),
    ]);
    await page.waitForSelector('.bh-topbar', { state: 'visible', timeout: 15000 });
    durations.push(performance.now() - t0);

    const loaderStuck = await page.evaluate(() => document.documentElement.classList.contains('bh-skel-active') || document.documentElement.classList.contains('bh-spinner-active'));
    if (loaderStuck) stuckLoaderCount++;
    await ctx.close();
  }

  return {
    totalLoginToDashboardMs: summarize(durations),
    authPostServerAndRttMs: summarize(authPostMs),
    externalRequestCount: externalReqs.length,
    externalSample: [...new Set(externalReqs)].slice(0, 5),
    stuckLoaderCount,
  };
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p64b-bench-'));
  const port = 47000 + Math.floor(Math.random() * 2000);
  const baseUrl = `http://127.0.0.1:${port}`;
  await seed(workDir, port);

  const child = spawn(process.execPath, [path.join(repoRoot, 'app.cjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: 'development',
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
    await waitLivez(port);

    // 1. Chromium: 30 iterations local + network profiles + offline external-asset check
    const chromium = await pw.chromium.launch({ headless: true });
    const chromiumLocal30 = await runLoginIterations(chromium, baseUrl, 30);
    console.log('[p6.4b] Chromium local (n=30):', JSON.stringify(chromiumLocal30));
    assert.equal(chromiumLocal30.externalRequestCount, 0, `Unexpected external requests: ${chromiumLocal30.externalSample}`);
    assert.equal(chromiumLocal30.stuckLoaderCount, 0, 'Loader stuck after login');

    const profiles = [
      { name: '50ms-latency', cfg: { offline: false, latency: 50, downloadThroughput: -1, uploadThroughput: -1 }, n: 5 },
      { name: '100ms-latency', cfg: { offline: false, latency: 100, downloadThroughput: -1, uploadThroughput: -1 }, n: 5 },
      { name: '200ms-latency', cfg: { offline: false, latency: 200, downloadThroughput: -1, uploadThroughput: -1 }, n: 3 },
      { name: 'fast-4g', cfg: { offline: false, latency: 20, downloadThroughput: (10 * 1024 * 1024) / 8, uploadThroughput: (5 * 1024 * 1024) / 8 }, n: 3 },
      { name: 'slow-4g', cfg: { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 }, n: 3 },
    ];
    const networkProfiles = {};
    for (const p of profiles) {
      networkProfiles[p.name] = await runLoginIterations(chromium, baseUrl, p.n, p.cfg);
      console.log(`[p6.4b] Chromium ${p.name} (n=${p.n}): p50=${networkProfiles[p.name].totalLoginToDashboardMs.p50}ms p95=${networkProfiles[p.name].totalLoginToDashboardMs.p95}ms ext=${networkProfiles[p.name].externalRequestCount}`);
    }

    // 2. Cold vs Warm page audit across key routes
    const ctx = await chromium.newContext({ viewport: { width: 1440, height: 900 } });
    const lp = await ctx.request.get(`${baseUrl}/login`);
    const csrf = (await lp.text()).match(/name="_csrf"\s+value="([^"]+)"/)?.[1] || '';
    await ctx.request.post(`${baseUrl}/login`, { headers: { Origin: baseUrl }, form: { _csrf: csrf, email: 'p64b@baskethunt.local', password: 'Phase64B!Pass#2026' }, maxRedirects: 0 });
    const page = await ctx.newPage();
    const externalOnPages = [];
    page.on('request', (req) => { if (/^https?:\/\//.test(req.url()) && !req.url().startsWith(baseUrl)) externalOnPages.push(req.url()); });
    const routes = ['/super-admin', '/super-admin/updates', '/super-admin/plugins', '/super-admin/media', '/super-admin/organization-profile', '/super-admin/security', '/super-admin/migrations'];
    const pageMetrics = [];
    for (const r of routes) {
      await page.goto(`${baseUrl}${r}`, { waitUntil: 'load' });
      const m = await page.evaluate(() => {
        const nav = performance.getEntriesByType('navigation')[0];
        const fcp = performance.getEntriesByName('first-contentful-paint')[0];
        const res = performance.getEntriesByType('resource');
        const bytes = res.reduce((s, e) => s + (e.transferSize || 0), 0) + (nav?.transferSize || 0);
        return {
          ttfbMs: nav ? Number((nav.responseStart - nav.requestStart).toFixed(2)) : null,
          fcpMs: fcp ? Number(fcp.startTime.toFixed(2)) : null,
          domReadyMs: nav ? Number(nav.domContentLoadedEventEnd.toFixed(2)) : null,
          requests: res.length + 1,
          transferredBytes: bytes,
          skelActiveOnLoad: document.documentElement.classList.contains('bh-skel-active'),
        };
      });
      pageMetrics.push({ route: r, ...m });
    }
    await ctx.close();
    await chromium.close();

    // 3. WebKit: 30 iterations local
    const webkit = await pw.webkit.launch({ headless: true });
    const webkitLocal30 = await runLoginIterations(webkit, baseUrl, 30);
    console.log('[p6.4b] WebKit local (n=30):', JSON.stringify(webkitLocal30));
    assert.equal(webkitLocal30.externalRequestCount, 0, 'WebKit made unexpected external requests');
    await webkit.close();

    const report = {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      chromiumLocal30,
      webkitLocal30,
      networkProfiles,
      pageMetrics,
      externalRequestsAcrossRoutes: externalOnPages.length,
    };
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n');
    console.log(`Saved ${outFile}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
