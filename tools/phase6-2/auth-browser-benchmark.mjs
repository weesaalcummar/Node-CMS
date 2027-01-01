#!/usr/bin/env node
/**
 * Phase 6.2 — Real Playwright Chromium Login-to-Interactive-Dashboard Benchmark
 *
 * Measures real browser login submission (clicking Sign In) through:
 * - POST /login server response
 * - Dashboard HTML TTFB
 * - DOMContentLoaded
 * - First Contentful Paint
 * - Skeleton overlay cleared (`!document.documentElement.classList.contains('bh-skel-active')`)
 * - Full window `load` event
 * - Detailed per-resource timings (flags slow external fetches like web-logo.png)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const repoRoot = '/Users/vishal/Desktop/BasketHunt Websites/Node-CMS-Phase5-6';
const args = process.argv.slice(2);
const getArg = (f, fb) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : fb; };
const label = getArg('--label', 'baseline');
const runs = Number(getArg('--runs', '5'));
const outFile = path.resolve(repoRoot, getArg('--out', `docs/evidence/v1.1.9/phase-6-2/auth-browser-${label}.json`));
const pwPath = '/tmp/pw-runner/node_modules/playwright-core';
const require = createRequire(import.meta.url);
const { chromium } = require(pwPath);

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return Number(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))].toFixed(2));
}
function summarize(arr) {
  if (!arr.length) return { avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  return {
    avg: Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)),
    p50: percentile(arr, 50),
    p95: percentile(arr, 95),
    p99: percentile(arr, 99),
    max: Number(Math.max(...arr).toFixed(2)),
  };
}

const TEST_PASSWORD = 'BenchAuthPassword!2026';

async function seed(workDir, port) {
  const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));
  const { PRODUCT_ID, CMS_VERSION } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));

  const dbPath = path.join(workDir, 'private', 'data', 'fe-auth.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  const mig = new MigrationEngine(db, path.join(workDir, 'private', 'update-state'));
  await mig.runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Auth Browser CMS');

  const now = new Date().toISOString();
  const pwHash = await hashPassword(TEST_PASSWORD);
  const tRow = (await db.query(`SELECT tenant_id FROM ${db.table('tenants')} ORDER BY is_primary DESC, id ASC LIMIT 1`)).rows[0];
  for (const [email, name, role] of [
    ['sa-br@baskethunt.local', 'Browser Super Admin', 'super_admin'],
    ['ta-br@baskethunt.local', 'Browser Tenant Admin', 'tenant_admin'],
  ]) {
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      [name, email, pwHash, role, now, now]
    );
    if (role !== 'super_admin') {
      const u = (await db.query(`SELECT id FROM ${db.table('administrators')} WHERE email = ?`, [email])).rows[0];
      await db.query(
        `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
         VALUES (?, ?, ?, 'active', ?)`,
        [String(tRow.tenant_id), Number(u.id), role, now]
      );
    }
  }
  await db.close();

  const cfgDir = path.join(workDir, 'private', 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID, installed: true, installedAt: now, installationId: 'fe-auth',
      version: CMS_VERSION, siteName: 'Auth Browser CMS', siteUrl: `http://127.0.0.1:${port}`,
      adminPath: '/super-admin', timezone: 'UTC', language: 'en', backupRetentionCount: 2, logLevel: 'error',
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
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for /livez');
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p62-browser-'));
  const port = 48000 + Math.floor(Math.random() * 1500);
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

    const roleRuns = {};
    let sampleResources = [];
    for (const [role, email, dashPath] of [
      ['super_admin', 'sa-br@baskethunt.local', '/super-admin'],
      ['tenant_admin', 'ta-br@baskethunt.local', '/admin/users'],
    ]) {
      const trials = [];
      for (let i = 0; i < runs; i++) {
        const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await ctx.newPage();

        await page.goto(`${baseUrl}/login`, { waitUntil: 'load' });
        await page.fill('#email', email);
        await page.fill('#password', TEST_PASSWORD);

        let postLoginMs = 0;
        let dashTtfbMs = 0;
        page.on('response', (res) => {
          if (res.url().endsWith('/login') && res.request().method() === 'POST') {
            postLoginMs = Number((performance.now() - clickT0).toFixed(2));
          }
        });

        const clickT0 = performance.now();
        await Promise.all([
          page.waitForURL(`**${dashPath}`, { timeout: 15_000 }),
          page.click('button[type="submit"]'),
        ]);
        const navUrlMs = Number((performance.now() - clickT0).toFixed(2));
        await page.waitForFunction(() => !document.documentElement.classList.contains('bh-skel-active'), null, { timeout: 15_000 });
        const interactiveNoSkelMs = Number((performance.now() - clickT0).toFixed(2));
        await page.waitForLoadState('load');
        const fullLoadMs = Number((performance.now() - clickT0).toFixed(2));

        const perf = await page.evaluate(() => {
          const nav = performance.getEntriesByType('navigation')[0];
          const fcp = performance.getEntriesByName('first-contentful-paint')[0];
          const resources = performance.getEntriesByType('resource').map((r) => ({
            name: r.name,
            initiatorType: r.initiatorType,
            duration: Number(r.duration.toFixed(2)),
            transferSize: r.transferSize || 0,
          }));
          return {
            navRedirectCount: nav?.redirectCount ?? 0,
            navRedirectMs: nav ? Number((nav.redirectEnd - nav.redirectStart).toFixed(2)) : 0,
            navTtfbMs: nav ? Number((nav.responseStart - nav.startTime).toFixed(2)) : 0,
            domInteractiveMs: nav ? Number(nav.domInteractive.toFixed(2)) : 0,
            domContentLoadedMs: nav ? Number(nav.domContentLoadedEventEnd.toFixed(2)) : 0,
            loadEventEndMs: nav ? Number(nav.loadEventEnd.toFixed(2)) : 0,
            fcpMs: fcp ? Number(fcp.startTime.toFixed(2)) : null,
            resources,
          };
        });
        dashTtfbMs = perf.navTtfbMs;
        if (role === 'super_admin' && i === 0) sampleResources = perf.resources;
        trials.push({
          trial: i + 1,
          postLoginMs,
          navUrlMs,
          dashTtfbMs,
          interactiveNoSkelMs,
          fullLoadMs,
          fcpMs: perf.fcpMs,
          domContentLoadedMs: perf.domContentLoadedMs,
          loadEventEndMs: perf.loadEventEndMs,
        });
        await ctx.close();
      }
      roleRuns[role] = {
        trials,
        summary: {
          postLoginMs: summarize(trials.map((t) => t.postLoginMs)),
          interactiveNoSkelMs: summarize(trials.map((t) => t.interactiveNoSkelMs)),
          fullLoadMs: summarize(trials.map((t) => t.fullLoadMs)),
          fcpMs: summarize(trials.filter((t) => t.fcpMs !== null).map((t) => t.fcpMs)),
        },
      };
    }

    const report = {
      generatedAt: new Date().toISOString(),
      phase: '6.2',
      label,
      runs,
      roleRuns,
      sampleDashboardResources: sampleResources,
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

    console.log(`\n=== Playwright Browser Login -> Interactive Dashboard (${label}) ===`);
    for (const [role, data] of Object.entries(roleRuns)) {
      console.log(`Role: ${role}`, JSON.stringify(data.summary));
    }
    console.log('Sample dashboard resources:', sampleResources.map((r) => `${r.name} (${r.duration}ms, ${r.transferSize}B)`));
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
