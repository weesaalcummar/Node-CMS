import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { BackgroundTaskService } from '../src/services/background-task-service.js';
import { AuditService } from '../src/services/audit-service.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { seedEnterpriseBaseline } from '../src/enterprise/bootstrap.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { hashPassword } from '../src/auth/password.js';

test('BackgroundTaskService: ack, dedupe, progress, concurrency, cancel, retry params & verified restart recovery', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-tasks-unit-'));
  try {
    const audit = new AuditService(() => null);
    const svc = new BackgroundTaskService(tmp, audit);

    // Immediate ack + progress reporting
    const t0 = performance.now();
    const { task, deduplicated } = svc.startTask({
      type: 'test.slow',
      title: 'Slow Test Task',
      actorEmail: 'admin@test.local',
      idempotencyKey: 'test.slow:1',
      cancellable: true,
      meta: { category: 'database', encrypt: true },
      runner: async (ctx) => {
        ctx.updateProgress({ stage: 'Step 1', message: 'Halfway', progress: 50, bytesDownloaded: 500, totalBytes: 1000 });
        await new Promise((r) => setTimeout(r, 80));
        return { stage: 'Done', message: 'Finished cleanly' };
      },
    });
    assert.equal(deduplicated, false);
    assert.ok(performance.now() - t0 < 50);

    // Duplicate prevention
    const dup = svc.startTask({
      type: 'test.slow',
      title: 'Slow Test Task Duplicate',
      actorEmail: 'admin@test.local',
      idempotencyKey: 'test.slow:1',
      runner: async () => ({}),
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.task.id, task.id);

    // Concurrent independent task + cancellation
    const { task: cancelMe } = svc.startTask({
      type: 'test.cancel',
      title: 'Cancellable Task',
      actorEmail: 'admin@test.local',
      cancellable: true,
      runner: async (ctx) => {
        for (let i = 0; i < 20; i++) {
          if (ctx.isCancelled()) return;
          await new Promise((r) => setTimeout(r, 25));
        }
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    const cancelRes = svc.cancel(cancelMe.id);
    assert.equal(cancelRes.ok, true);
    assert.equal(svc.get(cancelMe.id)?.status, 'cancelled');

    await new Promise((r) => setTimeout(r, 120));
    const finished = svc.get(task.id);
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.progress, 100);
    assert.equal(finished?.bytesDownloaded, 500);
    assert.equal(finished?.totalBytes, 1000);

    // Persist two interrupted update.install tasks: one matching active version (verified), one NOT matching (failed+retryable)
    const statePath = path.join(tmp, 'background-tasks.json');
    const existing = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const mk = (id: string, targetVersion: string) => ({
      id,
      type: 'update.install',
      title: `Install ${targetVersion}`,
      category: 'updates',
      status: 'running',
      progress: 80,
      stage: 'Restarting CMS',
      message: 'In progress',
      bytesDownloaded: null,
      totalBytes: null,
      tenantId: 't_alpha',
      permission: 'platform:update:execute',
      actorEmail: 'admin@test.local',
      idempotencyKey: null,
      retryable: false,
      cancellable: false,
      error: null,
      result: null,
      meta: { targetVersion, category: 'plugins', encrypt: true },
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      completedAt: null,
      updatedAt: new Date().toISOString(),
    });
    existing.push(mk('task_inst_ok', '2.1.1'));
    existing.push(mk('task_inst_fail', '9.9.9'));
    fs.writeFileSync(statePath, JSON.stringify(existing, null, 2));

    const svc2 = new BackgroundTaskService(tmp, audit, {
      verifyInterruptedInstall: (t) => t.meta?.targetVersion === '2.1.1',
    });
    assert.equal(svc2.get('task_inst_ok')?.status, 'completed', 'Verified target version must mark completed');
    assert.equal(svc2.get('task_inst_fail')?.status, 'failed', 'Unverified target version MUST NOT mark completed');
    assert.equal(svc2.get('task_inst_fail')?.error, 'INTERRUPTED_BY_RESTART');
    assert.equal(svc2.get('task_inst_fail')?.retryable, true);

    // Retry handler preserves original task parameters (meta, tenantId, actorEmail)
    let seenMeta: Record<string, unknown> | null = null;
    let seenTenant: string | null = null;
    let seenActor = '';
    svc2.registerRetryHandler('update.install', (t) => {
      seenMeta = t.meta;
      seenTenant = t.tenantId;
      seenActor = t.actorEmail;
    });
    const retryRes = await svc2.retry('task_inst_fail');
    assert.equal(retryRes.ok, true);
    assert.equal(seenMeta?.['category'], 'plugins');
    assert.equal(seenMeta?.['encrypt'], true);
    assert.equal(seenTenant, 't_alpha');
    assert.equal(seenActor, 'admin@test.local');

    assert.ok(svc2.clearCompleted() >= 1);
    svc.dispose();
    svc2.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2.1.1 API & UI: non-blocking 202, sync fallback, topbar indicator & permission isolation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-tasks-e2e-'));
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
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['Read Only Viewer', 'viewer@test.local', pw, 'auditor', 'active', now, now]
    );
    inst.ctx.configStore.save({
      product: 'baskethunt-cms',
      installed: true,
      siteName: 'BasketHunt v2.1.1 Test',
      version: '2.1.1',
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: sqliteFile },
      installedAt: now,
    } as Parameters<typeof inst.ctx.configStore.save>[0]);

    const unauth = await inst.app.inject({ method: 'GET', url: '/api/v1/tasks' });
    assert.ok(unauth.statusCode === 302 || unauth.statusCode === 401);

    const adminRow = (await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`,
      ['admin@test.local']
    )).rows[0]!;
    const viewerRow = (await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`,
      ['viewer@test.local']
    )).rows[0]!;
    const adminSess = await inst.ctx.sessions.create({ adminId: adminRow.id, ipAddress: '127.0.0.1', userAgent: 'v211-admin' });
    const viewerSess = await inst.ctx.sessions.create({ adminId: viewerRow.id, ipAddress: '127.0.0.1', userAgent: 'v211-viewer' });
    const adminCookie = `${SESSION_COOKIE_NAME}=${adminSess.rawToken}; bh_cms_panel=super_admin`;
    const viewerCookie = `${SESSION_COOKIE_NAME}=${viewerSess.rawToken}; bh_cms_panel=tenant_admin`;

    // Verify /super-admin/updates renders topbar indicator + async forms
    const pageRes = await inst.app.inject({ method: 'GET', url: '/super-admin/updates', headers: { cookie: adminCookie } });
    assert.equal(pageRes.statusCode, 200);
    assert.ok(pageRes.body.includes('bhBackgroundTasksStore'));
    assert.ok(pageRes.body.includes('bh-task-trigger'));
    assert.ok(pageRes.body.includes('data-bh-async="true"'));

    // Non-blocking 202 Accepted on Check for Updates
    const tStart = performance.now();
    const checkRes = await inst.app.inject({
      method: 'POST',
      url: '/super-admin/updates/git/check',
      headers: {
        cookie: adminCookie,
        accept: 'application/json',
        'x-bh-async': '1',
        'x-csrf-token': adminSess.csrfToken,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(adminSess.csrfToken)}`,
    });
    assert.equal(checkRes.statusCode, 202);
    assert.ok(performance.now() - tStart < 500);
    const checkJson = JSON.parse(checkRes.body);
    const taskId = checkJson.task?.id;
    assert.ok(taskId);

    // Permission isolation: restricted viewer CANNOT see or fetch admin's privileged task
    const viewerList = JSON.parse((await inst.app.inject({ method: 'GET', url: '/api/v1/tasks', headers: { cookie: viewerCookie } })).body);
    assert.equal(viewerList.tasks.some((t: { id: string }) => t.id === taskId), false, 'Viewer MUST NOT see privileged update task');
    const viewerGet = await inst.app.inject({ method: 'GET', url: `/api/v1/tasks/${taskId}`, headers: { cookie: viewerCookie } });
    assert.equal(viewerGet.statusCode, 403, 'Viewer MUST get 403 on privileged task detail');

    // Synchronous HTML form fallback (no X-BH-Async header) still works cleanly
    const syncRes = await inst.app.inject({
      method: 'POST',
      url: '/super-admin/updates/git/check',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(adminSess.csrfToken)}`,
    });
    assert.equal(syncRes.statusCode, 302, 'Synchronous form fallback must still redirect');
  } finally {
    if (inst?.app) await inst.app.close().catch(() => {});
    if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
    if (prevSec === undefined) delete process.env.COOKIE_SECURE;
    else process.env.COOKIE_SECURE = prevSec;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
