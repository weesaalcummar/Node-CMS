import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyRequest } from 'fastify';
import { getClientIp, isSameOriginRequest, resolveTrustProxyConfig } from '../src/middleware/security.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { JobsAndCacheService } from '../src/enterprise/jobs-cache.js';
import { createCmsApp } from '../src/core/app-factory.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';

function fakeReq(overrides: Partial<{
  ip: string;
  remoteAddress: string;
  headers: Record<string, string | undefined>;
}>): FastifyRequest {
  return {
    ip: overrides.ip ?? '203.0.113.10',
    socket: { remoteAddress: overrides.remoteAddress ?? '203.0.113.10' },
    headers: overrides.headers ?? {},
  } as unknown as FastifyRequest;
}

test('SEC-01: getClientIp trusts req.ip instead of spoofable leftmost X-Forwarded-For', () => {
  const req = fakeReq({
    ip: '198.51.100.42',
    remoteAddress: '127.0.0.1',
    headers: { 'x-forwarded-for': '1.2.3.4, 198.51.100.42' },
  });
  assert.equal(getClientIp(req), '198.51.100.42');

  assert.equal(resolveTrustProxyConfig(undefined), 'loopback');
  assert.equal(resolveTrustProxyConfig('false'), false);
  assert.equal(resolveTrustProxyConfig('true'), 'loopback');
  assert.deepEqual(resolveTrustProxyConfig('10.0.0.1, 10.0.0.2'), ['10.0.0.1', '10.0.0.2']);

  const hopFn = resolveTrustProxyConfig('1');
  assert.equal(typeof hopFn, 'function');
  if (typeof hopFn === 'function') {
    assert.equal(hopFn('127.0.0.1', 1), true);
    assert.equal(hopFn('127.0.0.1', 2), false);
  }
});

test('SEC-02: isSameOriginRequest rejects null origin, cross-site fetch, and untrusted X-Forwarded-Host', () => {
  const origTrust = process.env.TRUST_PROXY;
  try {
    process.env.TRUST_PROXY = 'loopback';

    // Rejects sandboxed Origin: null
    assert.equal(
      isSameOriginRequest(fakeReq({ headers: { host: 'cms.example.com', origin: 'null' } })),
      false
    );

    // Rejects cross-site Origin
    assert.equal(
      isSameOriginRequest(fakeReq({ headers: { host: 'cms.example.com', origin: 'https://evil.example' } })),
      false
    );

    // Allows matching Origin
    assert.equal(
      isSameOriginRequest(fakeReq({ headers: { host: 'cms.example.com', origin: 'https://cms.example.com' } })),
      true
    );

    // Rejects spoofed X-Forwarded-Host from non-loopback untrusted remoteAddress
    assert.equal(
      isSameOriginRequest(
        fakeReq({
          ip: '203.0.113.99',
          remoteAddress: '203.0.113.99',
          headers: {
            host: 'cms.example.com',
            'x-forwarded-host': 'evil.example',
            origin: 'https://evil.example',
          },
        })
      ),
      false
    );

    // Allows X-Forwarded-Host from loopback trusted proxy
    assert.equal(
      isSameOriginRequest(
        fakeReq({
          ip: '198.51.100.7',
          remoteAddress: '127.0.0.1',
          headers: {
            host: '127.0.0.1:3000',
            'x-forwarded-host': 'cms.example.com',
            origin: 'https://cms.example.com',
          },
        })
      ),
      true
    );

    // Rejects explicit cross-site Sec-Fetch-Site when Origin is omitted
    assert.equal(
      isSameOriginRequest(
        fakeReq({ headers: { host: 'cms.example.com', 'sec-fetch-site': 'cross-site' } })
      ),
      false
    );
  } finally {
    if (origTrust === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = origTrust;
  }
});

test('DB-01: withTransaction isolates concurrent transactions so rollback never corrupts sibling commit', async () => {
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    await db.executeDdl('CREATE TABLE bh_tx_test (id INTEGER PRIMARY KEY AUTOINCREMENT, val TEXT NOT NULL)');

    const pRollback = db
      .withTransaction(async (tx) => {
        await tx.query('INSERT INTO bh_tx_test (val) VALUES (?)', ['should-rollback']);
        await new Promise((r) => setTimeout(r, 25));
        throw new Error('intentional rollback');
      })
      .catch(() => 'rolled-back');

    const pCommit = db.withTransaction(async (tx) => {
      await tx.query('INSERT INTO bh_tx_test (val) VALUES (?)', ['should-commit']);
      return 'committed';
    });

    const [r1, r2] = await Promise.all([pRollback, pCommit]);
    assert.equal(r1, 'rolled-back');
    assert.equal(r2, 'committed');

    const rows = await db.query<{ val: string }>('SELECT val FROM bh_tx_test');
    assert.deepEqual(rows.rows.map((r) => r.val), ['should-commit']);
  } finally {
    await db.close();
  }
});

test('DB-02: background job worker claims jobs atomically and recovers abandoned running claims', async () => {
  const tmpLock = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-db02-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    const engine = new MigrationEngine(db, tmpLock);
    await engine.runUp(ALL_CMS_MIGRATIONS);

    const jobsA = new JobsAndCacheService(() => db);
    const jobsB = new JobsAndCacheService(() => db);
    let runs = 0;
    const handler = async () => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { handled: true };
    };
    jobsA.registerHandler('test_atomic', handler);
    jobsB.registerHandler('test_atomic', handler);

    const { jobId } = await jobsA.enqueue({
      jobType: 'test_atomic',
      tenantId: 'tn_test',
      idempotencyKey: 'atomic-once-1',
    });

    // Two workers race to process the same job — handler must run exactly once
    const [resA, resB] = await Promise.all([jobsA.processNextBatch(5), jobsB.processNextBatch(5)]);
    assert.equal(runs, 1);
    assert.equal(resA.processed + resB.processed, 1);

    const check = await db.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM ${db.table('background_jobs')} WHERE job_id = ?`,
      [jobId]
    );
    assert.equal(check.rows[0]?.status, 'completed');
    assert.equal(Number(check.rows[0]?.attempts), 1);

    // Abandoned running job with expired lease must be recovered and executed
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    await db.query(
      `INSERT INTO ${db.table('background_jobs')}
        (job_id, queue_name, job_type, tenant_id, app_id, priority, status, attempts, max_attempts, scheduled_for, created_at)
       VALUES (?, 'default', 'test_atomic', 'tn_test', 'central-cms', 5, 'running', 1, 3, ?, ?)`,
      ['job_abandoned_1', pastIso, pastIso]
    );
    const rec = await jobsA.processNextBatch(5);
    assert.equal(rec.processed, 1);
    assert.equal(runs, 2);
  } finally {
    await db.close();
    fs.rmSync(tmpLock, { recursive: true, force: true });
  }
});

test('UPD-01: pending-maintenance-clear.json clears maintenance mode after verified healthy startup', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-upd01-'));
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
      site: { siteName: 'UPD01 Test', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin User', email: 'a@b.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
    });

    ctx.maintenance.enable('Activating test release', 'rel-test-1');
    const clearMarker = path.join(ctx.paths.updateStateDir, 'pending-maintenance-clear.json');
    fs.writeFileSync(clearMarker, JSON.stringify({ jobId: 'rel-test-1', targetId: 'rel-test-1', action: 'activate' }));
    assert.equal(ctx.maintenance.isActive(), true);

    await app.close();

    // Reboot simulates supervisor starting new healthy release
    const reboot = await createCmsApp({ appRoot: workDir, consoleLogging: false });
    await reboot.app.ready();
    assert.equal(reboot.ctx.maintenance.isActive(), false);
    assert.equal(fs.existsSync(clearMarker), false);
    await reboot.app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
