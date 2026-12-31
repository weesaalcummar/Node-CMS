#!/usr/bin/env node
/**
 * Phase 5.5D1 — Strict Playwright 19-Route × 7-Viewport Frontend Regression Benchmark
 *
 * Spawns compiled `node app.cjs` in an isolated temp directory, authenticates as
 * Super Admin and Tenant Admin, and strictly validates 19 genuine CMS routes × 7 viewports
 * (133 checks):
 *   - HTTP 200 on every route and viewport
 *   - Page-specific content assertion (no blank/error/wrong pages)
 *   - No unexpected redirect to /login for authenticated routes
 *   - Zero unexpected console errors & zero CSP violations
 *   - Zero failed network resources (ignoring deliberate navigation aborts only)
 *   - Zero horizontal overflow (scrollWidth <= innerWidth + 1)
 *   - Zero clipped interactive controls inside overflow:hidden containers
 *   - Saves screenshots of all 5 Tenant Admin routes at 1024×768 for visual inspection
 *
 * Exits non-zero on ANY failure.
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
const outFile = path.resolve(getArg('--out', 'docs/evidence/v1.1.9/phase-5-6/frontend-19x7-results.json'));
const screenshotDir = path.resolve(getArg('--screenshots', 'docs/evidence/v1.1.9/phase-5-6/screenshots'));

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
  { name: 'Login', path: '/login', role: 'public', expectText: /Sign in to continue/i },
  { name: 'Public Home', path: '/', role: 'public', expectText: /BasketHunt|CMS|Sign in/i },
  { name: 'Super Admin Dashboard', path: '/super-admin', role: 'super_admin', expectText: /System Health|Super Governance|Dashboard/i },
  { name: 'Super Admin Tenants', path: '/super-admin/tenants', role: 'super_admin', expectText: /Tenants|Organization Directory/i },
  { name: 'Super Admin Organization Profile', path: '/super-admin/organization-profile', role: 'super_admin', expectText: /Organization Profile/i },
  { name: 'Super Admin Plugins', path: '/super-admin/plugins', role: 'super_admin', expectText: /Plugin Center/i },
  { name: 'Super Admin Modules', path: '/super-admin/modules', role: 'super_admin', expectText: /Module/i },
  { name: 'Super Admin Updates', path: '/super-admin/updates', role: 'super_admin', expectText: /Update/i },
  { name: 'Super Admin Media', path: '/super-admin/media', role: 'super_admin', expectText: /Media/i },
  { name: 'Super Admin Settings', path: '/super-admin/settings', role: 'super_admin', expectText: /Settings/i },
  { name: 'Super Admin Audit', path: '/super-admin/audit', role: 'super_admin', expectText: /Audit/i },
  { name: 'Super Admin Migrations', path: '/super-admin/migrations', role: 'super_admin', expectText: /Migration/i },
  { name: 'Super Admin Security', path: '/super-admin/security', role: 'super_admin', expectText: /Security/i },
  { name: 'Super Admin Profile', path: '/super-admin/profile', role: 'super_admin', expectText: /Profile|Account/i },
  { name: 'Tenant Admin Users', path: '/admin/users', role: 'tenant_admin', expectText: /Users/i, screenshot1024: 'ta-users-1024x768.png' },
  { name: 'Tenant Admin Branding', path: '/admin/branding', role: 'tenant_admin', expectText: /Branding|Theme/i, screenshot1024: 'ta-branding-1024x768.png' },
  { name: 'Tenant Admin IP Security', path: '/admin/ip-security', role: 'tenant_admin', expectText: /IP|Security/i, screenshot1024: 'ta-ip-security-1024x768.png' },
  { name: 'Tenant Admin Audit', path: '/admin/audit', role: 'tenant_admin', expectText: /Audit/i, screenshot1024: 'ta-audit-1024x768.png' },
  { name: 'Tenant Admin Settings', path: '/admin/settings', role: 'tenant_admin', expectText: /Settings/i, screenshot1024: 'ta-settings-1024x768.png' },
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
      COOKIE_SECURE: 'false',
      BH_SHARED_ROOT: path.join(workDir, 'private'),
      BH_RELEASE_DIR: repoRoot,
      BH_DISABLE_AUTO_UPDATER: 'true',
      BH_DISABLE_IMAGE_BACKFILL: 'true',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  fs.mkdirSync(screenshotDir, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  try {
    await waitLivez(port);
    const pubCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const saCtx = await loginContext(browser, baseUrl, 'fe-sa@baskethunt.local', 'FeSuper!2026');
    const taCtx = await loginContext(browser, baseUrl, 'fe-ta@baskethunt.local', 'FeTenant!2026');
    const ctxMap = { public: pubCtx, super_admin: saCtx, tenant_admin: taCtx };

    const matrixResults = [];
    let non200Count = 0;
    let redirectToLoginCount = 0;
    let contentMismatchCount = 0;
    let overflowCount = 0;
    let clippedControlCount = 0;
    let cspViolationCount = 0;
    let consoleErrorCount = 0;
    let failedReqCount = 0;

    for (const r of ROUTES) {
      const ctx = ctxMap[r.role];
      const page = await ctx.newPage();
      const consoleErrors = [];
      const cspViolations = [];
      const failedReqs = [];
      page.on('console', (msg) => {
        const txt = msg.text();
        if (msg.type() === 'error') {
          if (/Content Security Policy|violates the following Content Security Policy/i.test(txt)) {
            cspViolations.push(txt);
          }
          consoleErrors.push(txt);
        }
      });
      page.on('requestfailed', (req) => {
        const errText = req.failure()?.errorText || 'failed';
        // Ignore browser-canceled polling request caused purely by rapid viewport reload navigation
        if (errText === 'net::ERR_ABORTED' && req.url().includes('/progress')) return;
        failedReqs.push(`${req.url()} (${errText})`);
      });

      const routeViewports = [];
      for (const vp of VIEWPORTS) {
        await page.setViewportSize(vp);
        const t0 = performance.now();
        const resp = await page.goto(`${baseUrl}${r.path}`, { waitUntil: 'load', timeout: 15_000 });
        const loadMs = Number((performance.now() - t0).toFixed(2));
        const status = resp ? resp.status() : 0;
        const finalUrl = page.url();
        const bodyText = await page.evaluate(() => document.body ? document.body.innerText : '');
        const redirectedToLogin = r.role !== 'public' && /\/login(\?|$)/.test(finalUrl);
        const contentMatched = r.expectText ? r.expectText.test(bodyText) : bodyText.trim().length > 0;

        if (status !== 200) non200Count++;
        if (redirectedToLogin) redirectToLoginCount++;
        if (!contentMatched) contentMismatchCount++;

        const m = await page.evaluate(() => {
          const nav = performance.getEntriesByType('navigation')[0];
          const fcp = performance.getEntriesByName('first-contentful-paint')[0];
          const resources = performance.getEntriesByType('resource');
          const transferredBytes = resources.reduce((s, e) => s + (e.transferSize || 0), 0) + (nav?.transferSize || 0);
          const cssBytes = resources.filter((e) => e.initiatorType === 'link' || e.name.endsWith('.css')).reduce((s, e) => s + (e.transferSize || 0), 0);
          const jsBytes = resources.filter((e) => e.initiatorType === 'script' || e.name.endsWith('.js')).reduce((s, e) => s + (e.transferSize || 0), 0);
          const imgBytes = resources.filter((e) => e.initiatorType === 'img').reduce((s, e) => s + (e.transferSize || 0), 0);
          const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;

          // Check whether any interactive control/form/button inside main content is clipped by an ancestor overflow:hidden
          const clipped = [];
          const mainEl = document.querySelector('main, .bh-main, .bh-content');
          if (mainEl) {
            const controls = mainEl.querySelectorAll('button, input:not([type="hidden"]), select, textarea, a.bh-btn');
            for (const el of controls) {
              const rect = el.getBoundingClientRect();
              if (rect.width === 0 || rect.height === 0) continue;
              let parent = el.parentElement;
              while (parent && parent !== document.body) {
                const cs = window.getComputedStyle(parent);
                // Stop if control sits inside an intentionally scrollable table/tab wrapper
                if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') break;
                if (cs.overflowX === 'hidden' || cs.overflowX === 'clip') {
                  const pr = parent.getBoundingClientRect();
                  if (rect.right > pr.right + 2 && rect.left < pr.right) {
                    clipped.push({ tag: el.tagName.toLowerCase(), text: (el.textContent || el.getAttribute('name') || '').trim().slice(0, 32) });
                    break;
                  }
                }
                parent = parent.parentElement;
              }
            }
          }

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
            clippedControls: clipped.length,
            clippedSample: clipped.slice(0, 3),
            jsHeapMB,
          };
        });

        if (m.overflowX) overflowCount++;
        if (m.clippedControls > 0) clippedControlCount += m.clippedControls;

        if (r.screenshot1024 && vp.width === 1024 && vp.height === 768) {
          await page.screenshot({ path: path.join(screenshotDir, r.screenshot1024), fullPage: true });
        }

        routeViewports.push({
          viewport: `${vp.width}x${vp.height}`,
          status,
          redirectedToLogin,
          contentMatched,
          loadMs,
          ...m,
        });
      }

      cspViolationCount += cspViolations.length;
      consoleErrorCount += consoleErrors.length;
      failedReqCount += failedReqs.length;
      matrixResults.push({
        route: r.name,
        path: r.path,
        role: r.role,
        viewports: routeViewports,
        cspViolations,
        consoleErrors,
        failedReqs,
      });
      await page.close();
    }

    const passed = (
      non200Count === 0 &&
      redirectToLoginCount === 0 &&
      contentMismatchCount === 0 &&
      overflowCount === 0 &&
      clippedControlCount === 0 &&
      cspViolationCount === 0 &&
      consoleErrorCount === 0 &&
      failedReqCount === 0
    );

    const summary = {
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      totalRoutes: ROUTES.length,
      totalViewports: VIEWPORTS.length,
      totalChecks: ROUTES.length * VIEWPORTS.length,
      passed,
      non200Count,
      redirectToLoginCount,
      contentMismatchCount,
      overflowCount,
      clippedControlCount,
      cspViolationCount,
      consoleErrorCount,
      failedReqCount,
      routes: matrixResults,
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n', 'utf8');

    console.log(`[frontend-19x7] checks=${summary.totalChecks} passed=${passed} non200=${non200Count} loginRedirects=${redirectToLoginCount} contentMismatch=${contentMismatchCount} overflows=${overflowCount} clipped=${clippedControlCount} csp=${cspViolationCount} consoleErrors=${consoleErrorCount} failedReqs=${failedReqCount}`);
    console.table(matrixResults.map((r) => {
      const d = r.viewports.find((v) => v.viewport === '1440x900') || r.viewports[0];
      return {
        route: r.route,
        status: d.status,
        okContent: d.contentMatched,
        ttfb: d.ttfbMs,
        fcp: d.fcpMs,
        bytes: d.transferredBytes,
        overflows: r.viewports.filter((v) => v.overflowX).length,
        clipped: r.viewports.reduce((s, v) => s + v.clippedControls, 0),
        csp: r.cspViolations.length,
        errs: r.consoleErrors.length,
      };
    }));
    console.log(`Saved ${outFile}`);

    if (!passed) {
      console.error('STRICT FRONTEND BENCHMARK FAILED');
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!child.killed) child.kill('SIGKILL');
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
