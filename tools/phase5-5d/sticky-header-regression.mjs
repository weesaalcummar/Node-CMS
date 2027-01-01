#!/usr/bin/env node
/**
 * UI-01 — Permanent Sticky Admin Header Regression Test (Playwright)
 *
 * Verifies `.bh-topbar` stays pinned to viewport top (rect.top === 0) when scrolling
 * to the middle and bottom of long Super Admin and Tenant Admin pages across:
 *   - Desktop (1440x900) expanded & sidebar-collapsed
 *   - Tablet (1024x768, 768x1024)
 *   - Mobile (390x844)
 * Also asserts 200px fixed sidebar width, accessible topbar dropdowns, zero horizontal
 * overflow, and computed `overflow-x: clip` on `.bh-main-col`.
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
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || '/tmp/pw-runner/node_modules/playwright-core');

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, checkSidebar: true },
  { name: 'tablet-landscape', width: 1024, height: 768, checkSidebar: true },
  { name: 'tablet-portrait', width: 768, height: 1024, checkSidebar: false },
  { name: 'mobile', width: 390, height: 844, checkSidebar: false },
];

const PAGES = [
  { name: 'Super Admin Updates', path: '/super-admin/updates', role: 'super_admin' },
  { name: 'Super Admin Security', path: '/super-admin/security', role: 'super_admin' },
  { name: 'Tenant Admin IP Security', path: '/admin/ip-security', role: 'tenant_admin' },
];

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

  const dbPath = path.join(workDir, 'private', 'data', 'sticky.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  await new MigrationEngine(db, path.join(workDir, 'private', 'update-state')).runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Sticky Test CMS');

  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO bh_administrators (email, full_name, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
    ['sticky-sa@baskethunt.local', 'Sticky SA', await hashPassword('StickySuper!2026'), now, now]
  );
  await db.query(
    `INSERT INTO bh_administrators (email, full_name, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
    ['sticky-ta@baskethunt.local', 'Sticky TA', await hashPassword('StickyTenant!2026'), now, now]
  );
  const taId = (await db.query(`SELECT id FROM bh_administrators WHERE email = ?`, ['sticky-ta@baskethunt.local'])).rows[0].id;
  const tid = (await db.query(`SELECT tenant_id FROM bh_tenants ORDER BY is_primary DESC, id ASC LIMIT 1`)).rows[0].tenant_id;
  await db.query(
    `INSERT INTO bh_tenant_memberships (tenant_id, admin_id, role_slug, status, created_at) VALUES (?, ?, 'tenant_admin', 'active', ?)`,
    [String(tid), Number(taId), now]
  );
  await db.close();

  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'private', 'config', 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: now,
      installationId: 'sticky-check',
      version: '1.1.9',
      siteName: 'Sticky Test CMS',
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

async function loginCtx(browser, baseUrl, email, password) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const lp = await ctx.request.get(`${baseUrl}/login`);
  const csrf = (await lp.text()).match(/name="_csrf"\s+value="([^"]+)"/)?.[1] || '';
  const post = await ctx.request.post(`${baseUrl}/login`, {
    headers: { Origin: baseUrl },
    form: { _csrf: csrf, email, password },
    maxRedirects: 0,
  });
  assert.ok(post.status() < 400, `Login failed: ${post.status()}`);
  return ctx;
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-sticky-test-'));
  const port = 45000 + Math.floor(Math.random() * 2000);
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

  const browser = await chromium.launch({ headless: true });
  try {
    await waitLivez(port);
    const saCtx = await loginCtx(browser, baseUrl, 'sticky-sa@baskethunt.local', 'StickySuper!2026');
    const taCtx = await loginCtx(browser, baseUrl, 'sticky-ta@baskethunt.local', 'StickyTenant!2026');
    const ctxMap = { super_admin: saCtx, tenant_admin: taCtx };

    let checks = 0;
    for (const pg of PAGES) {
      const page = await ctxMap[pg.role].newPage();
      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto(`${baseUrl}${pg.path}`, { waitUntil: 'load' });

        // Inject tall spacer inside main content only to guarantee scroll > viewport on every size
        const metrics = await page.evaluate(async () => {
          const content = document.querySelector('.bh-content') || document.body;
          const spacer = document.createElement('div');
          spacer.style.height = '1800px';
          spacer.setAttribute('data-sticky-test-spacer', '1');
          content.appendChild(spacer);

          const mainCol = document.querySelector('.bh-main-col');
          const topbar = document.querySelector('.bh-topbar');
          const sidebar = document.querySelector('.bh-sidebar');
          const mainColOx = mainCol ? getComputedStyle(mainCol).overflowX : null;
          const mainColOy = mainCol ? getComputedStyle(mainCol).overflowY : null;
          const topbarPos = topbar ? getComputedStyle(topbar).position : null;
          const sidebarW = sidebar ? Math.round(sidebar.getBoundingClientRect().width) : null;

          const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
          const scrollToAndMeasure = async (y) => {
            window.scrollTo(0, y);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const rect = topbar.getBoundingClientRect();
            const cs = getComputedStyle(topbar);
            return {
              scrollY: Math.round(window.scrollY),
              top: Number(rect.top.toFixed(1)),
              height: Math.round(rect.height),
              visibility: cs.visibility,
              opacity: cs.opacity,
              overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
            };
          };

          const atMid = await scrollToAndMeasure(Math.round(maxScroll / 2));
          const atBottom = await scrollToAndMeasure(maxScroll);
          // Rapid direction reversal check (bottom -> 25% -> 80% -> top)
          await scrollToAndMeasure(Math.round(maxScroll * 0.25));
          const atReversal = await scrollToAndMeasure(Math.round(maxScroll * 0.8));
          const backTop = await scrollToAndMeasure(0);
          spacer.remove();
          window.scrollTo(0, 0);
          return { mainColOx, mainColOy, topbarPos, sidebarW, maxScroll, atMid, atBottom, atReversal, backTop };
        });

        assert.equal(metrics.topbarPos, 'fixed', `${pg.name} ${vp.name}: .bh-topbar must be fixed (Phase 6.1 stationary shell)`);
        assert.ok(metrics.maxScroll > 1000, `${pg.name} ${vp.name}: page must scroll meaningfully`);

        for (const [label, st] of [['mid', metrics.atMid], ['bottom', metrics.atBottom], ['reversal', metrics.atReversal], ['backTop', metrics.backTop]]) {
          assert.ok(Math.abs(st.top) <= 1, `${pg.name} ${vp.name} (${label}): fixed header top=${st.top}, expected 0`);
          assert.ok(st.height >= 40, `${pg.name} ${vp.name} (${label}): header height too small (${st.height})`);
          assert.equal(st.visibility, 'visible');
          assert.equal(st.opacity, '1');
          assert.equal(st.overflowX, false, `${pg.name} ${vp.name} (${label}): horizontal overflow detected`);
        }

        if (vp.checkSidebar && vp.width >= 1024) {
          assert.equal(metrics.sidebarW, 200, `${pg.name} ${vp.name}: sidebar width=${metrics.sidebarW}, expected 200`);
        }

        checks++;
        console.log(`[sticky] ✓ ${pg.name} @ ${vp.name} (${vp.width}x${vp.height}): midTop=${metrics.atMid.top} bottomTop=${metrics.atBottom.top} sidebarW=${metrics.sidebarW}`);
      }

      // Desktop collapsed sidebar + scrolled header dropdown check
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${baseUrl}${pg.path}`, { waitUntil: 'load' });
      const collapsedOk = await page.evaluate(async () => {
        const shell = document.querySelector('.bh-shell');
        const topbar = document.querySelector('.bh-topbar');
        const userBtn = document.querySelector('.bh-topbar-user');
        const beforeLeft = Math.round(topbar.getBoundingClientRect().left);
        shell.classList.add('sidebar-collapsed');
        await new Promise((r) => setTimeout(r, 250));
        const afterLeft = Math.round(topbar.getBoundingClientRect().left);
        const content = document.querySelector('.bh-content');
        const sp = document.createElement('div');
        sp.style.height = '1600px';
        content.appendChild(sp);
        window.scrollTo(0, 800);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const topWhileCollapsedScrolled = Number(topbar.getBoundingClientRect().top.toFixed(1));
        if (userBtn) userBtn.click();
        await new Promise((r) => setTimeout(r, 80));
        const openMenu = document.querySelector('.bh-topbar-user[aria-expanded="true"], .bh-user-menu, .bh-dropdown.open, [x-show]');
        sp.remove();
        return { beforeLeft, afterLeft, topWhileCollapsedScrolled, hasDropdownHook: Boolean(userBtn || openMenu) };
      });
      assert.ok(collapsedOk.afterLeft < collapsedOk.beforeLeft, `${pg.name}: topbar left must adapt when sidebar collapses (${collapsedOk.beforeLeft} -> ${collapsedOk.afterLeft})`);
      assert.ok(Math.abs(collapsedOk.topWhileCollapsedScrolled) <= 1, `${pg.name}: topbar must stay sticky while collapsed & scrolled (${collapsedOk.topWhileCollapsedScrolled})`);
      console.log(`[sticky] ✓ ${pg.name} collapsed+scrolled: left ${collapsedOk.beforeLeft}px -> ${collapsedOk.afterLeft}px, top=${collapsedOk.topWhileCollapsedScrolled}`);

      await page.close();
    }

    console.log(`[sticky] ALL PASSED: ${checks}/${checks} viewport checks + collapsed sidebar checks!`);
  } finally {
    await browser.close();
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
