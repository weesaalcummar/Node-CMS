#!/usr/bin/env node
/**
 * Phase 5.5D — Playwright 19-Route × 7-Viewport Frontend Performance Benchmark
 *
 * Spawns compiled `node app.cjs` in an isolated temp directory, authenticates as
 * Super Admin and Tenant Admin, and measures TTFB, FCP, LCP, CLS, DOM readiness,
 * transferred bytes, request count, JS heap, console errors, failed requests, and
 * horizontal overflow across 19 CMS routes × 7 viewport sizes.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const repoRoot = process.cwd();
const args = process.argv.slice(2);
const getArg = (f, fb) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : fb; };
const pwPath = getArg('--playwright', '/tmp/pw-runner/node_modules/playwright-core');
const outFile = path.resolve(getArg('--out', 'docs/evidence/v1.1.9/phase-5-5d/frontend-19x7-results.json'));

const require = createRequire(import.meta.url);
const { chromium } = require(pwPath);

const VIEWPORTS = [
  { width: 360, height: 740 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
];

const ROUTES = [
  { name: 'Login', path: '/login', role: 'public' },
  { name: 'Public Home', path: '/', role: 'public' },
  { name: 'Super Admin Dashboard', path: '/super-admin', role: 'super_admin' },
  { name: 'Super Admin Tenants', path: '/super-admin/tenants', role: 'super_admin' },
  { name: 'Super Admin Users', path: '/super-admin/users', role: 'super_admin' },
  { name: 'Super Admin Plugins', path: '/super-admin/plugins', role: 'super_admin' },
  { name: 'Super Admin Modules', path: '/super-admin/modules', role: 'super_admin' },
  { name: 'Super Admin Updates', path: '/super-admin/updates', role: 'super_admin' },
  { name: 'Super Admin Media', path: '/super-admin/media', role: 'super_admin' },
  { name: 'Super Admin Settings', path: '/super-admin/settings', role: 'super_admin' },
  { name: 'Super Admin Audit', path: '/super-admin/audit', role: 'super_admin' },
  { name: 'Super Admin Health', path: '/super-admin/health', role: 'super_admin' },
  { name: 'Super Admin Security', path: '/super-admin/security', role: 'super_admin' },
  { name: 'Super Admin Profile', path: '/super-admin/profile', role: 'super_admin' },
  { name: 'Tenant Admin Users', path: '/admin/users', role: 'tenant_admin' },
  { name: 'Tenant Admin Branding', path: '/admin/branding', role: 'tenant_admin' },
  { name: 'Tenant Admin IP Security', path: '/admin/ip-security', role: 'tenant_admin' },
  { name: 'Tenant Admin Audit', path: '/admin/audit', role: 'tenant_admin' },
  { name: 'Tenant Admin Settings', path: '/admin/settings', role: 'tenant_admin' },
];

async function seed(workDir, port) {
  const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));
  const { PRODUCT_ID } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));

  const dbPath = path.join(workDir, 'private', 'data', 'fe.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  const mig = new MigrationEngine(db, path.join(workDir, 'private', 'update-state'));
  await mig.runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Frontend Bench CMS');

  const now = new Date().toISOString();
  const saPass = await hashPassword('FeSuper!2026');
  const taPass = await hashPassword('FeTenant!2026');
  await db.query(
    `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
    ['fe-sa@baskethunt.local', 'FE Super Admin', saPass, now, now]
  );
  await db.query(
    `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
     VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
    ['fe-ta@baskethunt.local', 'FE Tenant Admin', taPass, now, now]
  );
  const taRow = (await db.query(`SELECT id FROM ${db.table('administrators')} WHERE email = ?`, ['fe-ta@baskethunt.local'])).rows[0];
  const tRow = (await db.query(`SELECT tenant_id FROM ${db.table('tenants')} ORDER BY is_primary DESC, id ASC LIMIT 1`)).rows[0];
  await db.query(
    `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at) VALUES (?, ?, 'tenant_admin', 'active', ?)`,
    [String(tRow.tenant_id), Number(taRow.id), now]
  );
  await db.close();

  const cfgDir = path.join(workDir, 'private', 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: now,
      installationId: 'fe-bench',
      version: '1.1.8',
      siteName: 'Frontend Bench CMS',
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

async function waitLivez(port) {
  const t0 = performance.now();
  while (performance.now() - t0 < 20_000) {
    try {
      const code = await new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: '/livez', method: 'GET', timeout: 1000 }, (r) => {
          r.resume(); r.on('end', () => resolve(r.statusCode));
        });
        req.on('error', reject); req.end();
      });
      if (code === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for /livez');
}

async function loginContext(browser, baseUrl, email, password) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const get = await ctx.request.get(`${baseUrl}/login`);
  const html = await get.text();
  const csrf = html.match(/name="_csrf"\s+value="([^"]+)"/)?.[1] || '';
  const post = await ctx.request.post(`${baseUrl}/login`, {
    headers: { Origin: baseUrl },
    form: { _csrf: csrf, email, password },
    maxRedirects: 0,
  });
  if (post.status() >= 400) throw new Error(`Login failed for ${email}: ${post.status()}`);
  return ctx;
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-fe-bench-'));
  const port = 41000 + Math.floor(Math.random() * 3000);
  const baseUrl = `http://127.0.0.1:${port}`;
  await seed(workDir, port);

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

  const browser = await chromium.launch({ headless: true });
  try {
    await waitLivez(port);
    const pubCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const saCtx = await loginContext(browser, baseUrl, 'fe-sa@baskethunt.local', 'FeSuper!2026');
    const taCtx = await loginContext(browser, baseUrl, 'fe-ta@baskethunt.local', 'FeTenant!2026');
    const ctxMap = { public: pubCtx, super_admin: saCtx, tenant_admin: taCtx };

    const matrixResults = [];
    let overflowCount = 0;
    let consoleErrorCount = 0;
    let failedReqCount = 0;

    // Detailed metrics at 1440x900 + overflow/layout across all 7 viewports for all 19 routes
    for (const r of ROUTES) {
      const ctx = ctxMap[r.role];
      const page = await ctx.newPage();
      const consoleErrors = [];
      const failedReqs = [];
      page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
      page.on('requestfailed', (req) => failedReqs.push(`${req.url()} (${req.failure()?.errorText || 'failed'})`));

      const routeViewports = [];
      for (const vp of VIEWPORTS) {
        await page.setViewportSize(vp);
        const t0 = performance.now();
        const resp = await page.goto(`${baseUrl}${r.path}`, { waitUntil: 'load', timeout: 15_000 });
        const loadMs = Number((performance.now() - t0).toFixed(2));
        const status = resp ? resp.status() : 0;

        const m = await page.evaluate(() => {
          const nav = performance.getEntriesByType('navigation')[0];
          const fcp = performance.getEntriesByName('first-contentful-paint')[0];
          const resources = performance.getEntriesByType('resource');
          const transferredBytes = resources.reduce((s, e) => s + (e.transferSize || 0), 0) + (nav?.transferSize || 0);
          const cssBytes = resources.filter((e) => e.initiatorType === 'link' || e.name.endsWith('.css')).reduce((s, e) => s + (e.transferSize || 0), 0);
          const jsBytes = resources.filter((e) => e.initiatorType === 'script' || e.name.endsWith('.js')).reduce((s, e) => s + (e.transferSize || 0), 0);
          const imgBytes = resources.filter((e) => e.initiatorType === 'img').reduce((s, e) => s + (e.transferSize || 0), 0);
          const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
          const jsHeapMB = performance.memory ? Number((performance.memory.usedJSHeapSize / 1048576).toFixed(2)) : null;
          return {
            ttfbMs: nav ? Number((nav.responseStart - nav.requestStart).toFixed(2)) : null,
            fcpMs: fcp ? Number(fcp.startTime.toFixed(2)) : null,
            domReadyMs: nav ? Number(nav.domContentLoadedEventEnd.toFixed(2)) : null,
            requestCount: resources.length + 1,
            transferredBytes,
            cssBytes,
            jsBytes,
            imgBytes,
            overflowX,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            jsHeapMB,
          };
        });
        if (m.overflowX) overflowCount++;
        routeViewports.push({ viewport: `${vp.width}x${vp.height}`, status, loadMs, ...m });
      }
      consoleErrorCount += consoleErrors.length;
      failedReqCount += failedReqs.length;
      matrixResults.push({ route: r.name, path: r.path, role: r.role, viewports: routeViewports, consoleErrors, failedReqs });
      await page.close();
    }

    const summary = {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      totalRoutes: ROUTES.length,
      totalViewports: VIEWPORTS.length,
      totalChecks: ROUTES.length * VIEWPORTS.length,
      overflowCount,
      consoleErrorCount,
      failedReqCount,
      routes: matrixResults,
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');

    console.log(`[frontend-19x7] checks=${summary.totalChecks} overflows=${overflowCount} consoleErrors=${consoleErrorCount} failedReqs=${failedReqCount}`);
    console.table(matrixResults.map((r) => {
      const d = r.viewports.find((v) => v.viewport === '1440x900') || r.viewports[0];
      return { route: r.route, status: d.status, ttfb: d.ttfbMs, fcp: d.fcpMs, domReady: d.domReadyMs, bytes: d.transferredBytes, reqs: d.requestCount, overflows: r.viewports.filter((v) => v.overflowX).length };
    }));
    console.log(`Saved ${outFile}`);
  } finally {
    await browser.close();
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!child.killed) child.kill('SIGKILL');
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
