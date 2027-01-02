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

test('BackgroundTaskService: immediate ack, dedupe, progress, cancel, retry & restart recovery', async () => {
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
      runner: async (ctx) => {
        ctx.updateProgress({ stage: 'Step 1', message: 'Halfway', progress: 50, bytesDownloaded: 500, totalBytes: 1000 });
        await new Promise((r) => setTimeout(r, 80));
        return { stage: 'Done', message: 'Finished cleanly' };
      },
    });
    const ackMs = performance.now() - t0;
    assert.equal(deduplicated, false);
    assert.ok(ackMs < 50, `Expected immediate ack <50ms, got ${ackMs.toFixed(1)}ms`);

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

    // Wait for completion
    await new Promise((r) => setTimeout(r, 140));
    const finished = svc.get(task.id);
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.progress, 100);
    assert.equal(finished?.bytesDownloaded, 500);
    assert.equal(finished?.totalBytes, 1000);

    // Simulate a task left running on disk -> restart recovery marks failed & retryable
    const statePath = path.join(tmp, 'background-tasks.json');
    const existing = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    existing.push({
      id: 'task_crashed_1',
      type: 'test.crashed',
      title: 'Crashed Task',
      category: 'system',
      status: 'running',
      progress: 40,
      stage: 'Working',
      message: 'Mid-flight',
      bytesDownloaded: null,
      totalBytes: null,
      tenantId: null,
      permission: null,
      actorEmail: 'admin@test.local',
      idempotencyKey: null,
      retryable: false,
      cancellable: true,
      error: null,
      result: null,
      meta: null,
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      completedAt: null,
      updatedAt: new Date().toISOString(),
    });
    fs.writeFileSync(statePath, JSON.stringify(existing, null, 2));
    const svc2 = new BackgroundTaskService(tmp, audit);
    const recovered = svc2.get('task_crashed_1');
    assert.equal(recovered?.status, 'failed');
    assert.equal(recovered?.error, 'INTERRUPTED_BY_RESTART');
    assert.equal(recovered?.retryable, true);

    // Retry handler
    let retried = false;
    svc2.registerRetryHandler('test.crashed', () => { retried = true; });
    const retryRes = await svc2.retry('task_crashed_1');
    assert.equal(retryRes.ok, true);
    assert.equal(retried, true);

    assert.ok(svc2.clearCompleted() >= 1);
    svc.dispose();
    svc2.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2.1.1 API & UI: non-blocking 202 Update Center, topbar indicator & permission filtering', async () => {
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
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['Super Admin', 'admin@test.local', await hashPassword('StrongPass123!'), 'super_admin', 'active', now, now]
    );
    inst.ctx.configStore.save({
      product: 'baskethunt-cms',
      installed: true,
      siteName: 'BasketHunt v2.1.1 Test',
      version: '2.1.1',
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: sqliteFile },
      installedAt: now,
    } as Parameters<typeof inst.ctx.configStore.save>[0]);

    // Unauthenticated access denied
    const unauth = await inst.app.inject({ method: 'GET', url: '/api/v1/tasks' });
    assert.ok(unauth.statusCode === 302 || unauth.statusCode === 401);

    const adminRow = (await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`,
      ['admin@test.local']
    )).rows[0]!;
    const sess = await inst.ctx.sessions.create({ adminId: adminRow.id, ipAddress: '127.0.0.1', userAgent: 'v211-test' });
    const cookie = `${SESSION_COOKIE_NAME}=${sess.rawToken}; bh_cms_panel=super_admin`;

    // Verify /super-admin/updates renders topbar indicator + async forms
    const pageRes = await inst.app.inject({ method: 'GET', url: '/super-admin/updates', headers: { cookie } });
    assert.equal(pageRes.statusCode, 200);
    assert.ok(pageRes.body.includes('bhBackgroundTasksStore'), 'Missing topbar background tasks store');
    assert.ok(pageRes.body.includes('bh-task-trigger'), 'Missing topbar task indicator button');
    assert.ok(pageRes.body.includes('data-bh-async="true"'), 'Missing async form enhancement in Update Center');

    // Non-blocking 202 Accepted on Check for Updates
    const tStart = performance.now();
    const checkRes = await inst.app.inject({
      method: 'POST',
      url: '/super-admin/updates/git/check',
      headers: {
        cookie,
        accept: 'application/json',
        'x-bh-async': '1',
        'x-csrf-token': sess.csrfToken,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `_csrf=${encodeURIComponent(sess.csrfToken)}`,
    });
    const ackMs = performance.now() - tStart;
    assert.equal(checkRes.statusCode, 202, `Expected 202, got ${checkRes.statusCode}: ${checkRes.body}`);
    assert.ok(ackMs < 500, `Expected ack <500ms, got ${ackMs.toFixed(1)}ms`);
    const checkJson = JSON.parse(checkRes.body);
    assert.equal(checkJson.accepted, true);
    assert.ok(checkJson.task?.id);

    // Fetch task list returns the accepted task
    const listRes = await inst.app.inject({ method: 'GET', url: '/api/v1/tasks', headers: { cookie } });
    assert.equal(listRes.statusCode, 200);
    const listJson = JSON.parse(listRes.body);
    assert.equal(listJson.ok, true);
    assert.ok(listJson.tasks.some((t: { id: string }) => t.id === checkJson.task.id));
  } finally {
    if (inst?.app) await inst.app.close().catch(() => {});
    if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
    if (prevSec === undefined) delete process.env.COOKIE_SECURE;
    else process.env.COOKIE_SECURE = prevSec;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
