import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import {
  DashboardWidgetRegistry,
  DASHBOARD_WIDGET_TYPES,
  isSafeDeepLink,
  sanitizeWidgetPayload,
} from '../src/enterprise/dashboard-widget-registry.js';
import { CMS_PLUGIN_SDK_VERSION } from '../src/enterprise/plugin-service-registry.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { seedEnterpriseBaseline } from '../src/enterprise/bootstrap.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { hashPassword } from '../src/auth/password.js';

test('v2.2.0 DashboardWidgetRegistry: 10 types, security, cache, concurrency, timeout & isolation', async () => {
  assert.equal(CMS_PLUGIN_SDK_VERSION, '1.2.0');
  assert.equal(DASHBOARD_WIDGET_TYPES.length, 36);

  // Safe deep-link validation
  assert.equal(isSafeDeepLink('/admin/pim/products'), '/admin/pim/products');
  assert.equal(isSafeDeepLink('/app/demo/home'), '/app/demo/home');
  assert.equal(isSafeDeepLink('javascript:alert(1)'), undefined);
  assert.equal(isSafeDeepLink('https://evil.example.com'), undefined);
  assert.equal(isSafeDeepLink('/admin/../secret'), undefined);

  const reg = new DashboardWidgetRegistry();
  let calls = 0;
  let maxConcurrent = 0;
  let currentConcurrent = 0;

  reg.register({
    ownerPluginId: 'ref-plugin',
    ownerName: 'Reference Plugin',
    widget: {
      id: 'kpi',
      title: 'Ref KPI',
      type: 'metric',
      cacheTTL: 60,
      provider: async (ctx) => {
        calls++;
        currentConcurrent++;
        maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
        await new Promise((r) => setTimeout(r, 30));
        currentConcurrent--;
        return { value: 42, label: `Items (${ctx.tenantId})`, trend: '+5%', trendDirection: 'up' };
      },
    },
  });

  // Cross-plugin ownership protection
  assert.throws(() => {
    reg.register({
      ownerPluginId: 'ref-plugin',
      ownerName: 'Evil',
      widget: { id: 'bad..id', title: 'Bad', type: 'metric', provider: () => ({ value: 0 }) },
    });
  });

  // Execute twice concurrently -> deduped to 1 call
  const mkCtx = (tenantId: string) => ({
    tenantId,
    organizationName: 'Test Org',
    userId: 1,
    userEmail: 'admin@test.local',
    userRole: 'super_admin',
    permissions: new Set<string>(),
    locale: 'en-IN',
    timezone: 'Asia/Kolkata',
    dateRange: '30d',
    settings: {},
    signal: new AbortController().signal,
  });

  const [r1, r2] = await Promise.all([
    reg.execute('ref-plugin.kpi', mkCtx('t1')),
    reg.execute('ref-plugin.kpi', mkCtx('t1')),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(calls, 1, 'Concurrent identical requests must deduplicate');

  // Warm cache hit
  const rWarm = await reg.execute('ref-plugin.kpi', mkCtx('t1'));
  assert.equal(rWarm.cached, true);
  assert.equal(calls, 1);

  // Tenant isolation -> separate cache key
  const rT2 = await reg.execute('ref-plugin.kpi', mkCtx('t2'));
  assert.equal(rT2.ok, true);
  assert.equal(calls, 2, 'Different tenant MUST NOT share cached widget response');

  // Timeout isolation
  reg.register({
    ownerPluginId: 'slow-plugin',
    ownerName: 'Slow',
    widget: {
      id: 'hang',
      title: 'Slow Widget',
      type: 'metric',
      cacheTTL: 0,
      provider: async (ctx) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 2000);
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
        return { value: 1 };
      },
    },
  });
  const rSlow = await reg.execute('slow-plugin.hang', mkCtx('t1'), { timeoutMs: 250 });
  assert.equal(rSlow.ok, false);
  assert.equal(rSlow.errorCode, 'TIMEOUT');

  // Failing provider isolation
  reg.register({
    ownerPluginId: 'bad-plugin',
    ownerName: 'Bad',
    widget: {
      id: 'throw',
      title: 'Broken Widget',
      type: 'metric',
      cacheTTL: 0,
      provider: async () => { throw new Error('boom secret sql'); },
    },
  });
  const rBad = await reg.execute('bad-plugin.throw', mkCtx('t1'));
  assert.equal(rBad.ok, false);
  assert.equal(rBad.errorCode, 'PROVIDER_ERROR');
  assert.ok(!String(rBad.error).includes('secret sql'), 'Internal error details must never leak');

  // Sanitization check
  const san = sanitizeWidgetPayload('table', {
    columns: ['Name', 'Status'],
    rows: [['Item 1', 'Active']],
  });
  assert.deepEqual(san?.['columns'], ['Name', 'Status']);

  // Concurrency benchmark (50 widgets)
  const benchReg = new DashboardWidgetRegistry();
  for (let i = 0; i < 50; i++) {
    benchReg.register({
      ownerPluginId: 'bench',
      ownerName: 'Bench',
      widget: {
        id: `w_${i}`,
        title: `Widget ${i}`,
        type: 'metric',
        cacheTTL: 120,
        provider: async () => ({ value: i, label: `Metric ${i}` }),
      },
    });
  }
  for (const n of [1, 10, 25, 50]) {
    const ids = Array.from({ length: n }, (_, i) => `bench.w_${i}`);
    const t0 = performance.now();
    await Promise.all(ids.map((id) => benchReg.execute(id, mkCtx('tbench'))));
    const coldMs = performance.now() - t0;
    const t1 = performance.now();
    await Promise.all(ids.map((id) => benchReg.execute(id, mkCtx('tbench'))));
    const warmMs = performance.now() - t1;
    console.log(`[BENCH] widgets=${n} cold=${coldMs.toFixed(2)}ms warm=${warmMs.toFixed(2)}ms`);
  }

  assert.equal(reg.unregisterByOwner('ref-plugin'), 1);
  assert.equal(reg.get('ref-plugin.kpi'), null);
});

test('v2.2.0 Admin Center /admin Dashboard, Settings persistence & strict sidebar accordion', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v220-e2e-'));
  fs.symlinkSync(path.join(process.cwd(), 'views'), path.join(tmp, 'views'), 'dir');
  fs.symlinkSync(path.join(process.cwd(), 'public'), path.join(tmp, 'public'), 'dir');
  const prevAllow = process.env.BH_ALLOW_SQLITE_TEST;
  const prevSec = process.env.COOKIE_SECURE;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.COOKIE_SECURE = 'false';

  let inst: Awaited<ReturnType<typeof createCmsApp>> | undefined;
  try {
    inst = await createCmsApp({ appRoot: tmp, sharedRoot: path.join(tmp, 'private'), consoleLogging: false });
    await inst.app.ready();
    const sqliteFile = path.join(tmp, 'private/storage/baskethunt.sqlite');
    fs.mkdirSync(path.dirname(sqliteFile), { recursive: true });
    await inst.ctx.dbManager.connect({ driver: 'sqlite', prefix: 'bh_', sqlitePath: sqliteFile });
    const mig = new MigrationEngine(inst.ctx.dbManager.get(), path.join(tmp, 'private/locks'));
    await mig.runUp(ALL_CMS_MIGRATIONS);
    await seedEnterpriseBaseline(inst.ctx.dbManager.get());
    const db = inst.ctx.dbManager.get();
    const now = new Date().toISOString();
    const pw = await hashPassword('StrongPass123!');
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['Super Admin', 'admin@test.local', pw, 'super_admin', 'active', now, now]
    );
    inst.ctx.configStore.save({
      product: 'baskethunt-cms',
      installed: true,
      siteName: 'BasketHunt v2.2.0',
      version: '2.2.0',
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: sqliteFile },
      installedAt: now,
    } as Parameters<typeof inst.ctx.configStore.save>[0]);

    const adminRow = (await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`,
      ['admin@test.local']
    )).rows[0]!;
    const sess = await inst.ctx.sessions.create({ adminId: adminRow.id, ipAddress: '127.0.0.1', userAgent: 'v220-test' });
    const adminCookie = `${SESSION_COOKIE_NAME}=${sess.rawToken}; bh_cms_panel=tenant_admin`;

    // /admin returns HTTP 200 (Dashboard, NOT redirect to /admin/users)
    const dashRes = await inst.app.inject({ method: 'GET', url: '/admin', headers: { cookie: adminCookie } });
    assert.equal(dashRes.statusCode, 200);
    assert.ok(dashRes.body.includes('data-open-group=""'), 'All sidebar groups MUST start collapsed on /admin Dashboard');
    assert.ok(dashRes.body.includes('href="/admin"'), 'Brand & Dashboard links must point to /admin');
    assert.ok(dashRes.body.includes('href="/admin/dashboard/settings"'), 'Standalone Dashboard Settings link missing');
    assert.ok(!dashRes.body.includes('openGroup === \'tenant\' || openGroup === \'apps\''), 'Conflicting OR expansion rule must be removed');
    assert.ok(dashRes.body.includes('cms.org-members'), 'Native CMS org-members widget missing');
    assert.ok(!dashRes.body.includes('cms.recent-audit'), 'Audit logs MUST NOT appear on the Admin Center Dashboard');
    assert.ok(dashRes.body.includes('echarts.min.js'), 'Local bundled ECharts script missing');

    // /admin/users expands ONLY tenant group
    const usersRes = await inst.app.inject({ method: 'GET', url: '/admin/users', headers: { cookie: adminCookie } });
    assert.equal(usersRes.statusCode, 200);
    assert.ok(usersRes.body.includes('data-open-group="tenant"'), '/admin/users must expand ONLY tenant group');

    // Batched widget data API returns real CMS data
    const batchRes = await inst.app.inject({
      method: 'POST',
      url: '/api/v1/admin/dashboard/widgets/batch',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'x-csrf-token': sess.csrfToken,
      },
      payload: JSON.stringify({ widgetIds: ['cms.org-members', 'cms.active-plugins', 'cms.quick-actions'], dateRange: '30d' }),
    });
    assert.equal(batchRes.statusCode, 200);
    const batchJson = JSON.parse(batchRes.body);
    assert.equal(batchJson.ok, true);
    assert.equal(batchJson.results.length, 3);
    assert.ok(batchJson.results.every((r: { ok: boolean }) => r.ok));

    // /admin/dashboard/settings renders & persists org default
    const setRes = await inst.app.inject({ method: 'GET', url: '/admin/dashboard/settings?scope=org', headers: { cookie: adminCookie } });
    assert.equal(setRes.statusCode, 200);
    assert.ok(setRes.body.includes('data-open-group=""'), 'All groups start collapsed on Dashboard Settings');

    const saveRes = await inst.app.inject({
      method: 'POST',
      url: '/admin/dashboard/settings',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/x-www-form-urlencoded',
        'x-csrf-token': sess.csrfToken,
      },
      payload: new URLSearchParams({
        _csrf: sess.csrfToken,
        scope: 'org',
        w_cms_org_members_present: '1',
        w_cms_org_members_enabled: '1',
        w_cms_org_members_order: '5',
        w_cms_org_members_size: 'medium',
        w_cms_org_members_refresh: '180',
      }).toString(),
    });
    assert.equal(saveRes.statusCode, 302);
    assert.ok(String(saveRes.headers.location).includes('status=saved'));

    // Reset restores defaults cleanly
    const resetRes = await inst.app.inject({
      method: 'POST',
      url: '/admin/dashboard/settings/reset',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/x-www-form-urlencoded',
        'x-csrf-token': sess.csrfToken,
      },
      payload: new URLSearchParams({ _csrf: sess.csrfToken, scope: 'org' }).toString(),
    });
    assert.equal(resetRes.statusCode, 302);
    assert.ok(String(resetRes.headers.location).includes('status=reset'));
  } finally {
    if (inst?.app) await inst.app.close().catch(() => {});
    if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
    if (prevSec === undefined) delete process.env.COOKIE_SECURE;
    else process.env.COOKIE_SECURE = prevSec;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
