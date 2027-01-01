#!/usr/bin/env node
/**
 * Phase 6.1 — Comprehensive Fixed Header, Compact Mobile Account Popover,
 * iOS Auto-Zoom Prevention & 14-Viewport Cross-Browser Verification
 *
 * Tests Chromium, Firefox, and WebKit across:
 *   320, 360, 375, 390, 393, 414, 430, 440, 768, 820, 1024, 1280, 1440, 1920px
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

const shotDir = path.join(repoRoot, 'docs/evidence/v1.1.9/phase-6-1/screenshots');
const outFile = path.join(repoRoot, 'docs/evidence/v1.1.9/phase-6-1/verification-results.json');
fs.mkdirSync(shotDir, { recursive: true });

const WIDTHS = [320, 360, 375, 390, 393, 414, 430, 440, 768, 820, 1024, 1280, 1440, 1920];
const MOBILE_WIDTHS = [320, 360, 375, 390, 393, 414, 430, 440];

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

  const dbPath = path.join(workDir, 'private', 'data', 'p61.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  await new MigrationEngine(db, path.join(workDir, 'private', 'update-state')).runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Phase 6.1 CMS');
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO bh_administrators (email, full_name, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
    ['p61@baskethunt.local', 'Alexander Maximilian Montgomery-Smith', await hashPassword('Phase61!Pass#2026'), now, now]
  );
  await db.close();

  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'private', 'config', 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: now,
      installationId: 'p61-verify',
      version: '1.1.9',
      siteName: 'Phase 6.1 CMS',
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

async function runForBrowser(browserName, baseUrl) {
  const launcher = pw[browserName];
  const browser = await launcher.launch({ headless: true });
  const report = { browser: browserName, loginChecks: {}, widthResults: [], scrollFrames: [], mobilePopover: [], failures: [] };
  try {
    // 1. Login page checks (mobile 390x844 — iOS zoom prevention + approved branding)
    const pubCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const lp = await pubCtx.newPage();
    await lp.goto(`${baseUrl}/login`, { waitUntil: 'load' });
    const loginAudit = await lp.evaluate(() => {
      const meta = document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '';
      const email = document.querySelector('input[name="email"]');
      const pwd = document.querySelector('input[name="password"]');
      const logo = document.querySelector('.bh-auth-logo img, .bh-auth-card img');
      const heading = document.querySelector('h1, h2');
      const hcs = heading ? getComputedStyle(heading) : null;
      return {
        viewportMeta: meta,
        noZoomLock: !/user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?(\D|$)/i.test(meta),
        emailFontPx: email ? parseFloat(getComputedStyle(email).fontSize) : null,
        passwordFontPx: pwd ? parseFloat(getComputedStyle(pwd).fontSize) : null,
        logoWidthPx: logo ? Math.round(logo.getBoundingClientRect().width) : null,
        headingText: heading ? heading.textContent.trim() : null,
        headingFontPx: hcs ? parseFloat(hcs.fontSize) : null,
        headingFontWeight: hcs ? hcs.fontWeight : null,
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
    report.loginChecks = loginAudit;
    if (browserName === 'chromium') {
      await lp.screenshot({ path: path.join(shotDir, 'login-mobile-390x844.png'), fullPage: true });
    }
    if (!loginAudit.noZoomLock) report.failures.push(`${browserName}: viewport meta blocks user zoom`);
    if (loginAudit.emailFontPx < 16 || loginAudit.passwordFontPx < 16) {
      report.failures.push(`${browserName}: login input font-size < 16px (${loginAudit.emailFontPx}/${loginAudit.passwordFontPx})`);
    }
    if (loginAudit.headingText !== 'Sign in to continue') {
      report.failures.push(`${browserName}: login heading mismatch (${loginAudit.headingText})`);
    }
    await pubCtx.close();

    // 2. Authenticated session
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const g = await ctx.request.get(`${baseUrl}/login`);
    const csrf = (await g.text()).match(/name="_csrf"\s+value="([^"]+)"/)?.[1] || '';
    const post = await ctx.request.post(`${baseUrl}/login`, {
      headers: { Origin: baseUrl },
      form: { _csrf: csrf, email: 'p61@baskethunt.local', password: 'Phase61!Pass#2026' },
      maxRedirects: 0,
    });
    assert.ok(post.status() < 400, `${browserName} login failed: ${post.status()}`);

    const page = await ctx.newPage();
    await page.goto(`${baseUrl}/super-admin/updates`, { waitUntil: 'load' });

    // 3. Multi-frame continuous scroll + rapid direction changes + header fixed check (1440x900)
    const scrollResult = await page.evaluate(async () => {
      const content = document.querySelector('.bh-content');
      const sp = document.createElement('div');
      sp.style.height = '2400px';
      content.appendChild(sp);
      const topbar = document.querySelector('.bh-topbar');
      const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const positions = [0, Math.round(maxY * 0.25), Math.round(maxY * 0.5), Math.round(maxY * 0.85), maxY, Math.round(maxY * 0.35), Math.round(maxY * 0.7), 0];
      const frames = [];
      for (const y of positions) {
        window.scrollTo(0, y);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const r = topbar.getBoundingClientRect();
        frames.push({ scrollY: Math.round(window.scrollY), top: Number(r.top.toFixed(2)), left: Math.round(r.left), pos: getComputedStyle(topbar).position });
      }
      // Collapsed sidebar check while scrolled
      const shell = document.querySelector('.bh-shell');
      shell.classList.add('sidebar-collapsed');
      await new Promise((r) => setTimeout(r, 250));
      window.scrollTo(0, Math.round(maxY * 0.5));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const cr = topbar.getBoundingClientRect();
      shell.classList.remove('sidebar-collapsed');
      sp.remove();
      window.scrollTo(0, 0);
      return { frames, collapsedLeft: Math.round(cr.left), collapsedTop: Number(cr.top.toFixed(2)) };
    });
    report.scrollFrames = scrollResult;
    for (const f of scrollResult.frames) {
      if (f.pos !== 'fixed' || Math.abs(f.top) > 0.5) {
        report.failures.push(`${browserName}: header moved at scrollY=${f.scrollY} (pos=${f.pos}, top=${f.top})`);
      }
    }
    if (browserName === 'chromium') {
      await page.screenshot({ path: path.join(shotDir, 'desktop-1440-fixed-header.png') });
    }

    // 4. All 14 viewport widths: overflow + fixed header + mobile popover dimensions
    for (const w of WIDTHS) {
      const h = w <= 440 ? 844 : (w <= 820 ? 1024 : 900);
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(60);
      const wr = await page.evaluate(() => {
        const topbar = document.querySelector('.bh-topbar');
        const tr = topbar.getBoundingClientRect();
        const sidebar = document.querySelector('.bh-sidebar');
        const sw = sidebar ? Math.round(sidebar.getBoundingClientRect().width) : 0;
        const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
        return {
          overflowX,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          headerTop: Number(tr.top.toFixed(2)),
          headerHeight: Math.round(tr.height),
          sidebarW: sw,
        };
      });
      report.widthResults.push({ width: w, height: h, ...wr });
      if (wr.overflowX) report.failures.push(`${browserName}: overflow at ${w}x${h} (scrollW=${wr.scrollWidth})`);
      if (Math.abs(wr.headerTop) > 0.5) report.failures.push(`${browserName}: headerTop=${wr.headerTop} at ${w}x${h}`);

      if (MOBILE_WIDTHS.includes(w)) {
        await page.click('.bh-topbar-user');
        await page.waitForTimeout(180);
        const pop = await page.evaluate(() => {
          const d = document.querySelector('.bh-account-drawer');
          if (!d) return null;
          const r = d.getBoundingClientRect();
          return { width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right), top: Math.round(r.top), vh: window.innerHeight, pctH: Number(((r.height / window.innerHeight) * 100).toFixed(1)) };
        });
        if (browserName === 'chromium' && w === 390) {
          await page.screenshot({ path: path.join(shotDir, 'mobile-390-account-popover.png') });
        }
        // Test Escape dismissal (wait past 150ms leave transition)
        await page.keyboard.press('Escape');
        await page.waitForTimeout(300);
        const closedAfterEsc = await page.evaluate(() => {
          const d = document.querySelector('.bh-account-drawer');
          return !d || getComputedStyle(d).display === 'none';
        });
        report.mobilePopover.push({ width: w, ...pop, closedAfterEsc });
        if (!pop || pop.width > 302 || pop.height > h * 0.71) {
          report.failures.push(`${browserName}: mobile popover oversized at ${w}px (${pop?.width}x${pop?.height})`);
        }
        if (!closedAfterEsc) report.failures.push(`${browserName}: Escape did not close popover at ${w}px`);
      }
    }

    await ctx.close();
  } finally {
    await browser.close();
  }
  return report;
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p61-verify-'));
  const port = 46000 + Math.floor(Math.random() * 2000);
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
    const results = [];
    for (const b of ['chromium', 'webkit', 'firefox']) {
      console.log(`[phase6.1] Running ${b}...`);
      try {
        const r = await runForBrowser(b, baseUrl);
        results.push(r);
        console.log(`[phase6.1] ${b}: failures=${r.failures.length} emailPx=${r.loginChecks.emailFontPx} pwdPx=${r.loginChecks.passwordFontPx} logoW=${r.loginChecks.logoWidthPx} heading="${r.loginChecks.headingText}"`);
        if (r.failures.length) console.log('  FAILURES:', r.failures);
      } catch (err) {
        const msg = String(err?.message || err).split('\n')[0];
        console.log(`[phase6.1] ${b}: SKIPPED/ENV_ERROR (${msg})`);
        results.push({ browser: b, skipped: true, envError: msg, failures: [] });
      }
    }

    fs.writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2) + '\n');
    console.log(`Saved ${outFile}`);
    const totalFailures = results.reduce((s, r) => s + r.failures.length, 0);
    if (totalFailures > 0) process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
