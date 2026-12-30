import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { BoundedTtlMap } from '../src/core/bounded-cache.js';
import { MaintenanceMode } from '../src/middleware/maintenance.js';
import { createAppPaths } from '../src/core/paths.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { createCmsApp } from '../src/core/app-factory.js';
import { getSettingValue, invalidateSettingsCache } from '../src/enterprise/enterprise-context.js';

test('CACHE-01: BoundedTtlMap enforces maxEntries LRU eviction and TTL expiration', async () => {
  const cache = new BoundedTtlMap<string, number>(3, 150);
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  assert.equal(cache.size, 3);
  // Touch 'a' so 'b' becomes oldest
  assert.equal(cache.get('a'), 1);
  cache.set('d', 4);
  assert.equal(cache.size, 3);
  assert.equal(cache.get('b'), undefined, 'Oldest untouched key should be evicted');
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('d'), 4);

  // TTL expiry
  await new Promise((r) => setTimeout(r, 170));
  assert.equal(cache.get('a'), undefined);
});

test('MAINT-01: MaintenanceMode caches state and invalidates immediately on enable/disable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-maint-cache-'));
  try {
    const paths = createAppPaths({ appRoot: tmp });
    fs.mkdirSync(paths.updateStateDir, { recursive: true });
    const maint = new MaintenanceMode(paths);
    assert.equal(maint.isActive(), false);
    maint.enable('Planned window', 'job-1');
    assert.equal(maint.isActive(), true);
    assert.equal(maint.getState()?.jobId, 'job-1');
    maint.disable();
    assert.equal(maint.isActive(), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MIG-0010: Phase 2B indexes exist, are idempotent, and satisfy background_jobs poll query plan', async () => {
  const tmpLock = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-mig10-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    const engine = new MigrationEngine(db, tmpLock);
    await engine.runUp(ALL_CMS_MIGRATIONS);
    // Re-running must be safely idempotent
    const rerun = await engine.runUp(ALL_CMS_MIGRATIONS);
    assert.equal(rerun.applied.length, 0);

    for (const [table, idx] of [
      ['background_jobs', 'idx_jobs_poll_due'],
      ['background_jobs', 'idx_jobs_idem_key'],
      ['login_attempts', 'idx_login_attempts_email_time'],
      ['login_attempts', 'idx_login_attempts_ip_time'],
      ['comm_messages', 'idx_comm_msg_tenant_status'],
      ['webhook_deliveries', 'idx_whd_tenant_id'],
      ['audit_logs', 'idx_audit_event_id'],
      ['cache_entries', 'idx_cache_expires'],
      ['sessions', 'idx_sessions_expires'],
    ] as const) {
      assert.equal(await db.indexExists(table, idx), true, `Missing index ${idx} on ${table}`);
    }

    const plan = await db.query<Record<string, unknown>>(
      `EXPLAIN QUERY PLAN SELECT * FROM ${db.table('background_jobs')} WHERE status = 'queued' AND scheduled_for <= ? ORDER BY priority ASC, id ASC LIMIT 5`,
      [new Date().toISOString()]
    );
    const planText = JSON.stringify(plan.rows);
    assert.match(planText, /idx_jobs_poll_due/, `Expected idx_jobs_poll_due in query plan, got ${planText}`);
    // Verify rollback ownership: down() drops indexes created by 0010 and preserves pre-existing indexes
    const preDb = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
    try {
      const mig0010 = ALL_CMS_MIGRATIONS.find((m) => m.id === '0010_phase2b_indexes_and_perf')!;
      const mig0010Idx = ALL_CMS_MIGRATIONS.indexOf(mig0010);
      const preEngine = new MigrationEngine(preDb, tmpLock);
      await preEngine.runUp(ALL_CMS_MIGRATIONS.slice(0, mig0010Idx));
      await preDb.executeDdl(`CREATE INDEX IF NOT EXISTS "idx_tenants_status" ON "${preDb.table('tenants')}" ("status")`);
      assert.equal(await preDb.indexExists('tenants', 'idx_tenants_status'), true);

      await mig0010.up(preDb);
      assert.equal(await preDb.indexExists('background_jobs', 'idx_jobs_poll_due'), true);

      await mig0010.down!(preDb);
      assert.equal(await preDb.indexExists('background_jobs', 'idx_jobs_poll_due'), false, '0010 down() must drop index it created');
      assert.equal(await preDb.indexExists('tenants', 'idx_tenants_status'), true, '0010 down() must NEVER drop pre-existing index');

      // Reinstall idempotently
      await mig0010.up(preDb);
      assert.equal(await preDb.indexExists('background_jobs', 'idx_jobs_poll_due'), true);
    } finally {
      await preDb.close();
    }
  } finally {
    await db.close();
    fs.rmSync(tmpLock, { recursive: true, force: true });
  }
});

test('ACT-OWN-01: activation-queue defers completion when maintenance is held by a conflicting owner', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-act-own-'));
  const origAllow = process.env.BH_ALLOW_SQLITE_TEST;
  const origDis = process.env.BH_DISABLE_AUTO_UPDATER;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_DISABLE_AUTO_UPDATER = 'true';
  try {
    for (const dir of ['views', 'public', 'migrations']) {
      const s = path.join(process.cwd(), dir);
      if (fs.existsSync(s)) fs.cpSync(s, path.join(workDir, dir), { recursive: true });
    }
    const { app, ctx } = await createCmsApp({ appRoot: workDir, consoleLogging: false });
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Own Test', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin User', email: 'a@b.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
    });

    const relId = '1.1.8-own';
    const relDir = path.join(ctx.paths.releasesRoot, relId);
    fs.mkdirSync(relDir, { recursive: true });
    const actFile = path.join(ctx.paths.updateStateDir, 'activation.json');
    fs.writeFileSync(actFile, JSON.stringify({ id: 'git-plan-1', release: relId, status: 'restarting' }));
    // Conflicting manual maintenance
    ctx.maintenance.enable('Manual operator hold', 'manual-conflict-99');
    await app.close();

    const r = await createCmsApp({ appRoot: workDir, releaseDir: relDir, consoleLogging: false });
    r.ctx.releaseManager.switchReleaseAtomic(relId, 'test');
    await r.app.ready();

    const actAfter = JSON.parse(fs.readFileSync(actFile, 'utf8'));
    assert.equal(actAfter.status, 'restarting', 'Must defer completion when maintenance is owned by another actor');
    assert.equal(r.ctx.maintenance.isActive(), true, 'Conflicting maintenance must remain active');
    assert.equal(r.ctx.maintenance.getState()?.jobId, 'manual-conflict-99');
    await r.app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('CACHE-02 & PUB-01: negative settings caching, invalidation, and zero duplicate SQL on public /', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-perf-pub-'));
  const origAllow = process.env.BH_ALLOW_SQLITE_TEST;
  const origDis = process.env.BH_DISABLE_AUTO_UPDATER;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_DISABLE_AUTO_UPDATER = 'true';
  try {
    for (const dir of ['views', 'public', 'migrations']) {
      const s = path.join(process.cwd(), dir);
      if (fs.existsSync(s)) fs.cpSync(s, path.join(workDir, dir), { recursive: true });
    }
    const { app, ctx } = await createCmsApp({ appRoot: workDir, consoleLogging: false });
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Perf Test', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin User', email: 'a@b.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
    });

    const db = ctx.dbManager.get();
    const als = new AsyncLocalStorage<{ seen: Set<string>; dups: number; total: number }>();
    const origQuery = db.query.bind(db);
    db.query = async (sql, params = []) => {
      const store = als.getStore();
      if (store) {
        store.total += 1;
        const sig = `${String(sql).replace(/\s+/g, ' ').trim()}::${JSON.stringify(params)}`;
        if (store.seen.has(sig)) store.dups += 1;
        else store.seen.add(sig);
      }
      return origQuery(sql, params);
    };

    // Negative caching check
    invalidateSettingsCache();
    const storeNeg = { seen: new Set<string>(), dups: 0, total: 0 };
    await als.run(storeNeg, async () => {
      assert.equal(await getSettingValue(ctx, 'definitely_missing_key', 'fallback-1'), 'fallback-1');
      assert.equal(await getSettingValue(ctx, 'definitely_missing_key', 'fallback-1'), 'fallback-1');
    });
    assert.equal(storeNeg.total, 1, 'Missing setting should be negatively cached after first lookup');

    // Public / must have ZERO duplicate SQL queries
    await app.ready();
    const storePub = { seen: new Set<string>(), dups: 0, total: 0 };
    const res = await als.run(storePub, () => app.inject({ method: 'GET', url: '/' }));
    assert.equal(res.statusCode, 200);
    assert.equal(storePub.dups, 0, `Expected 0 duplicate SQL on GET /, got ${storePub.dups}`);

    // Verify async logger buffers and flushes cleanly
    ctx.logger.info('perf-test', 'Async log verification line');
    await ctx.logger.flush();
    assert.match(fs.readFileSync(ctx.logger.getLogFilePath(), 'utf8'), /Async log verification line/);

    // Verify Tenant Admin pagination, search, and /admin/ip-security loading (section === 'ip')
    const sess = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'perf-test' });
    const cookie = `bh_cms_session=${sess.rawToken}`;
    const ipRes = await app.inject({ method: 'GET', url: '/admin/ip-security?q=nonexistent', headers: { cookie } });
    assert.equal(ipRes.statusCode, 200);
    const usrRes = await app.inject({ method: 'GET', url: '/admin/users?page=1&per_page=10&q=Admin', headers: { cookie } });
    assert.equal(usrRes.statusCode, 200);
    assert.match(usrRes.body, /Admin User/);

    await app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
