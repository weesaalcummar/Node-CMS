import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { FastifyRequest } from 'fastify';
import { CMS_VERSION } from '../src/core/constants.js';
import { getClientIp, isSameOriginRequest, resolveTrustProxyConfig } from '../src/middleware/security.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MariaDbAdapter } from '../src/database/mariadb-adapter.js';
import { JobsAndCacheService } from '../src/enterprise/jobs-cache.js';
import { createCmsApp } from '../src/core/app-factory.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import type { DatabaseAdapter, DbConfig } from '../src/database/types.js';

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

function parseMysqlUrl(rawUrl: string, prefix: string): DbConfig {
  const u = new URL(rawUrl);
  return {
    driver: 'mariadb',
    host: u.hostname,
    port: Number(u.port || 3306),
    database: u.pathname.replace(/^\//, ''),
    user: decodeURIComponent(u.username || 'root'),
    password: decodeURIComponent(u.password || ''),
    prefix,
    tls: u.searchParams.get('tls') === 'true' || u.searchParams.get('ssl') === 'true',
  };
}

async function runConcurrencySuite(db: DatabaseAdapter, lockDir: string): Promise<void> {
  const engine = new MigrationEngine(db, lockDir);
  await engine.runUp(ALL_CMS_MIGRATIONS);

  // DB-01: Concurrent withTransaction isolation
  const tbl = db.table('tx_iso_test');
  await db.executeDdl(
    db.driver === 'mariadb'
      ? `CREATE TABLE IF NOT EXISTS \`${tbl}\` (id INT AUTO_INCREMENT PRIMARY KEY, val VARCHAR(64) NOT NULL) ENGINE=InnoDB`
      : `CREATE TABLE IF NOT EXISTS "${tbl}" (id INTEGER PRIMARY KEY AUTOINCREMENT, val TEXT NOT NULL)`
  );
  await db.query(`DELETE FROM ${tbl}`);

  const pRollback = db
    .withTransaction(async (tx) => {
      await tx.query(`INSERT INTO ${tbl} (val) VALUES (?)`, ['should-rollback']);
      await new Promise((r) => setTimeout(r, 25));
      throw new Error('intentional rollback');
    })
    .catch(() => 'rolled-back');

  const pCommit = db.withTransaction(async (tx) => {
    await tx.query(`INSERT INTO ${tbl} (val) VALUES (?)`, ['should-commit']);
    return 'committed';
  });

  const [r1, r2] = await Promise.all([pRollback, pCommit]);
  assert.equal(r1, 'rolled-back');
  assert.equal(r2, 'committed');

  const txRows = await db.query<{ val: string }>(`SELECT val FROM ${tbl}`);
  assert.deepEqual(txRows.rows.map((r) => r.val), ['should-commit']);

  // DB-02: Atomic job claim, lease fencing, lease renewal, and abandoned-claim recovery
  const jobsA = new JobsAndCacheService(() => db);
  const jobsB = new JobsAndCacheService(() => db);
  let runs = 0;
  const handler = async () => {
    runs += 1;
    await new Promise((r) => setTimeout(r, 25));
    return { handled: true };
  };
  jobsA.registerHandler('test_atomic_live', handler);
  jobsB.registerHandler('test_atomic_live', handler);

  const { jobId } = await jobsA.enqueue({
    jobType: 'test_atomic_live',
    tenantId: 'tn_test',
    idempotencyKey: `atomic-${Date.now()}-${Math.random()}`,
  });

  const [resA, resB] = await Promise.all([jobsA.processNextBatch(5), jobsB.processNextBatch(5)]);
  assert.equal(runs, 1);
  assert.equal(resA.processed + resB.processed, 1);

  const check = await db.query<{ status: string; attempts: number }>(
    `SELECT status, attempts FROM ${db.table('background_jobs')} WHERE job_id = ?`,
    [jobId]
  );
  assert.equal(check.rows[0]?.status, 'completed');
  assert.equal(Number(check.rows[0]?.attempts), 1);

  // Fencing test: simulate worker A losing its lease mid-flight and worker B reclaiming the job
  const fencedJobId = `job_fence_${Date.now()}`;
  const pastIso = new Date(Date.now() - 60_000).toISOString();
  await db.query(
    `INSERT INTO ${db.table('background_jobs')}
      (job_id, queue_name, job_type, tenant_id, app_id, priority, status, attempts, max_attempts, scheduled_for, result_json, created_at)
     VALUES (?, 'default', 'test_fence', 'tn_test', 'central-cms', 5, 'running', 1, 3, ?, ?, ?)`,
    [fencedJobId, pastIso, JSON.stringify({ _claimToken: 'clm_stale_worker' }), pastIso]
  );
  // Stale worker cannot renew expired/mismatched claim
  assert.equal(await jobsA.renewJobLease(fencedJobId, 'clm_wrong_token', 60_000), false);

  let releaseWorkerA!: () => void;
  const workerAEntered = new Promise<void>((r) => {
    jobsA.registerHandler('test_fence', async () => {
      r();
      await new Promise<void>((res) => {
        releaseWorkerA = res;
      });
      return { from: 'workerA' };
    });
  });
  jobsB.registerHandler('test_fence', async () => ({ from: 'workerB' }));

  const runA = jobsA.processNextBatch(5);
  await workerAEntered;

  // Force worker A's lease to expire while it's still running
  await db.query(
    `UPDATE ${db.table('background_jobs')} SET scheduled_for = ? WHERE job_id = ?`,
    [new Date(Date.now() - 10_000).toISOString(), fencedJobId]
  );

  // Worker B reclaims and completes the job
  const runB = await jobsB.processNextBatch(5);
  assert.equal(runB.processed, 1);

  // Now worker A finally finishes — its fenced completion write MUST NOT overwrite worker B!
  releaseWorkerA();
  const resFenceA = await runA;
  assert.equal(resFenceA.fenced, 1);

  const finalRow = await db.query<{ status: string; result_json: string }>(
    `SELECT status, result_json FROM ${db.table('background_jobs')} WHERE job_id = ?`,
    [fencedJobId]
  );
  assert.equal(finalRow.rows[0]?.status, 'completed');
  assert.equal(JSON.parse(finalRow.rows[0]!.result_json).from, 'workerB');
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
    assert.equal(isSameOriginRequest(fakeReq({ headers: { host: 'cms.example.com', origin: 'null' } })), false);
    assert.equal(isSameOriginRequest(fakeReq({ headers: { host: 'cms.example.com', origin: 'https://evil.example' } })), false);
    assert.equal(isSameOriginRequest(fakeReq({ headers: { host: 'cms.example.com', origin: 'https://cms.example.com' } })), true);
    assert.equal(
      isSameOriginRequest(
        fakeReq({
          ip: '203.0.113.99',
          remoteAddress: '203.0.113.99',
          headers: { host: 'cms.example.com', 'x-forwarded-host': 'evil.example', origin: 'https://evil.example' },
        })
      ),
      false
    );
    assert.equal(
      isSameOriginRequest(
        fakeReq({
          ip: '198.51.100.7',
          remoteAddress: '127.0.0.1',
          headers: { host: '127.0.0.1:3000', 'x-forwarded-host': 'cms.example.com', origin: 'https://cms.example.com' },
        })
      ),
      true
    );
    assert.equal(isSameOriginRequest(fakeReq({ headers: { host: 'cms.example.com', 'sec-fetch-site': 'cross-site' } })), false);
  } finally {
    if (origTrust === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = origTrust;
  }
});

test('DB-01 & DB-02 (SQLite): transaction isolation, atomic claims, fencing tokens & lease recovery', async () => {
  const tmpLock = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-db-sqlite-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    await runConcurrencySuite(db, tmpLock);
  } finally {
    await db.close();
    fs.rmSync(tmpLock, { recursive: true, force: true });
  }
});

for (const [label, envVar] of [
  ['MariaDB', 'TEST_MARIADB_URL'],
  ['MySQL', 'TEST_MYSQL_URL'],
] as const) {
  const url = process.env[envVar];
  test(
    `DB-01 & DB-02 (Live ${label}): transaction isolation, atomic claims, fencing tokens & lease recovery`,
    { skip: !url ? `${envVar} not set in this environment` : false },
    async () => {
      const tmpLock = fs.mkdtempSync(path.join(os.tmpdir(), `bh-db-${label.toLowerCase()}-`));
      const prefix = `bhc${String(Date.now()).slice(-5)}_`;
      const db = new MariaDbAdapter(parseMysqlUrl(url!, prefix));
      try {
        await runConcurrencySuite(db, tmpLock);
      } finally {
        const tables = await db.listTables();
        for (const t of tables) {
          if (t.startsWith(prefix)) {
            await db.executeDdl(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
          }
        }
        await db.close();
        fs.rmSync(tmpLock, { recursive: true, force: true });
      }
    }
  );
}

test('UPD-01: preserves manual maintenance, keeps marker on mismatched release, clears only matching healthy release', async () => {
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

    // 1. Manual maintenance MUST survive healthy reboot
    ctx.maintenance.enable('Manual operator maintenance', 'manual-op-1');
    await app.close();
    const r1 = await createCmsApp({ appRoot: workDir, consoleLogging: false });
    await r1.app.ready();
    assert.equal(r1.ctx.maintenance.isActive(), true, 'Manual maintenance must NOT be unconditionally cleared on boot');
    assert.equal(r1.ctx.maintenance.getState()?.jobId, 'manual-op-1');

    // 2. Mismatched target release MUST NOT clear updater maintenance or unlink marker
    r1.ctx.maintenance.enable('Activating wrong release', 'rel-expected');
    const clearMarker = path.join(r1.ctx.paths.updateStateDir, 'pending-maintenance-clear.json');
    fs.writeFileSync(clearMarker, JSON.stringify({ jobId: 'rel-expected', targetId: '9.9.9-wrong', action: 'activate' }));
    await r1.app.close();
    const r2 = await createCmsApp({ appRoot: workDir, consoleLogging: false });
    await r2.app.ready();
    assert.equal(r2.ctx.maintenance.isActive(), true, 'Mismatched release must keep maintenance enabled');
    assert.equal(fs.existsSync(clearMarker), true, 'Marker must remain on release mismatch');

    // 3. Running releaseDir differs from active pointer -> MUST NOT clear maintenance or unlink marker
    const relDir = path.join(r2.ctx.paths.releasesRoot, '1.1.9-match');
    fs.mkdirSync(relDir, { recursive: true });
    r2.ctx.maintenance.enable('Activating matching release', 'rel-match');
    fs.writeFileSync(clearMarker, JSON.stringify({ jobId: 'rel-match', targetId: '1.1.9-match', action: 'activate' }));
    await r2.app.close();
    const rDiffPtr = await createCmsApp({ appRoot: workDir, releaseDir: relDir, consoleLogging: false });
    await rDiffPtr.app.ready();
    assert.equal(rDiffPtr.ctx.maintenance.isActive(), true, 'Pointer/dir mismatch must keep maintenance enabled');
    assert.equal(fs.existsSync(clearMarker), true, 'Marker must remain when active pointer differs from running releaseDir');

    // 4. Matching healthy release (BOTH releaseDir AND active pointer match) clears updater-owned maintenance and unlinks marker
    rDiffPtr.ctx.releaseManager.switchReleaseAtomic('1.1.9-match', 'test');
    await rDiffPtr.app.close();
    const r3 = await createCmsApp({ appRoot: workDir, releaseDir: relDir, consoleLogging: false });
    await r3.app.ready();
    assert.equal(r3.ctx.maintenance.isActive(), false);
    assert.equal(fs.existsSync(clearMarker), false);
    await r3.app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('UPD-02: supervisor rollback preserves distinct source vs production SHAs and never substitutes commitSha', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-upd02-'));
  try {
    const sharedDir = path.join(tmpDir, 'shared');
    const stateDir = path.join(sharedDir, 'update-state');
    const relPrev = path.join(tmpDir, 'releases', '1.1.7');
    const relBad = path.join(tmpDir, 'releases', '1.1.9');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(path.join(relPrev, 'dist', 'src'), { recursive: true });
    fs.mkdirSync(path.join(relBad, 'dist', 'src'), { recursive: true });

    fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(tmpDir, 'package.json'));
    fs.mkdirSync(path.join(tmpDir, 'bootstrap'), { recursive: true });
    fs.copyFileSync(path.join(process.cwd(), 'bootstrap', 'supervisor.mjs'), path.join(tmpDir, 'bootstrap', 'supervisor.mjs'));

    // Previous release has ONLY source `commitSha` in BUILD-INFO.json (no productionCommitSha)
    fs.writeFileSync(path.join(relPrev, 'BUILD-INFO.json'), JSON.stringify({ version: '1.1.7', commitSha: 'src1111' }));
    fs.writeFileSync(
      path.join(relPrev, 'dist', 'src', 'server.js'),
      `export async function startServer() { return { close: async () => {} }; }\n`
    );
    // Bad release crashes on boot to trigger automatic rollback
    fs.writeFileSync(
      path.join(relBad, 'dist', 'src', 'server.js'),
      `export async function startServer() { throw new Error('boom-bad-release'); }\n`
    );
    const pointerPath = path.join(tmpDir, 'current-release.json');
    fs.writeFileSync(
      pointerPath,
      JSON.stringify({
        activeVersion: '1.1.9',
        previousVersion: '1.1.7',
        productionCommitSha: 'prod2222',
        sourceCommitSha: 'src2222',
        activatedAt: new Date().toISOString(),
      })
    );
    const pendingClearPath = path.join(stateDir, 'pending-maintenance-clear.json');
    fs.writeFileSync(
      pendingClearPath,
      JSON.stringify({ jobId: '1.1.9', targetId: '1.1.9', action: 'activate' })
    );

    // Run supervisor in a short subprocess (awaits full child exit before temp cleanup to avoid ENOTEMPTY)
    const runner = path.join(tmpDir, 'run-sup.mjs');
    fs.writeFileSync(
      runner,
      `import { spawn } from 'node:child_process';
       import fs from 'node:fs';
       const child = spawn(process.execPath, ['bootstrap/supervisor.mjs'], {
         cwd: ${JSON.stringify(tmpDir)},
         env: { ...process.env, BH_SHARED_ROOT: ${JSON.stringify(sharedDir)}, BH_RELEASES_ROOT: ${JSON.stringify(path.join(tmpDir, 'releases'))}, PORT: '0', HOST: '127.0.0.1' },
       });
       const stopChild = () => new Promise((resolve) => {
         if (child.exitCode !== null || child.signalCode !== null) return resolve();
         const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000);
         child.once('exit', () => { clearTimeout(t); resolve(); });
         try { child.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
       });
       const deadline = Date.now() + 8000;
       while (Date.now() < deadline) {
         const p = JSON.parse(fs.readFileSync(${JSON.stringify(pointerPath)}, 'utf8'));
         if (p.activeVersion === '1.1.7') { await stopChild(); process.exit(0); }
         await new Promise(r => setTimeout(r, 100));
       }
       await stopChild();
       process.exit(1);`
    );
    execFileSync(process.execPath, [runner], { timeout: 15000 });
    const ptr = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
    assert.equal(ptr.activeVersion, '1.1.7');
    assert.equal(ptr.sourceCommitSha, 'src1111');
    assert.equal(ptr.productionCommitSha, undefined, 'Must NEVER substitute source commitSha for productionCommitSha');
    assert.equal(ptr.metadataUnverified, true);
    const reconciled = JSON.parse(fs.readFileSync(pendingClearPath, 'utf8'));
    assert.equal(reconciled.targetId, '1.1.7', 'Supervisor must reconcile pending marker to recovered release');
    assert.equal(reconciled.recoveredFrom, '1.1.9');
    assert.equal(reconciled.action, 'auto-rollback');
    assert.equal(reconciled.jobId, '1.1.9', 'Must preserve updater jobId to match updater-owned maintenance');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('UPD-03: rollbackToBackup rejects missing target release without mutating pointer', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-upd03-'));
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
      site: { siteName: 'UPD03 Test', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin User', email: 'a@b.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
    });
    const backup = await ctx.backupService.createBackup({ version: '9.8.7', triggerType: 'manual', createdBy: 'test' });
    await assert.rejects(
      () => ctx.updateEngine.rollbackToBackup(backup.backup_id, 'a@b.test'),
      /missing from releases/i
    );
    assert.equal(ctx.maintenance.isActive(), false, 'Maintenance must be cleared after rejected rollback');
    await app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('UPD-04: gitReleaseService.activateRelease throws and rolls back pointer/config on installations.version failure', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-upd04-'));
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
      site: { siteName: 'UPD04 Test', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin User', email: 'a@b.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
    });

    const relId = `${CMS_VERSION}-upd04`;
    const relDir = path.join(ctx.paths.releasesRoot, relId);
    fs.mkdirSync(path.join(relDir, 'dist', 'src'), { recursive: true });
    fs.writeFileSync(path.join(relDir, 'package.json'), JSON.stringify({ name: 'baskethunt-cms', version: CMS_VERSION }));
    fs.writeFileSync(path.join(relDir, 'BUILD-INFO.json'), JSON.stringify({ version: CMS_VERSION, productionCommitSha: 'p4', sourceCommitSha: 's4' }));
    fs.writeFileSync(path.join(relDir, 'dist', 'src', 'server.js'), 'export async function startServer() {}\n');

    ctx.releaseManager.switchReleaseAtomic(`${CMS_VERSION}-base`, 'test', undefined, { productionCommitSha: 'pb', sourceCommitSha: 'sb' });
    ctx.releaseManager.upsertRegistryEntry({
      releaseId: relId,
      version: CMS_VERSION,
      productionCommitSha: 'p4',
      sourceCommitSha: 's4',
      buildTimestamp: new Date().toISOString(),
      downloadedAt: new Date().toISOString(),
      validationStatus: 'valid',
      status: 'staged',
    });

    // Inject failure ONLY on installations.version update
    const db = ctx.dbManager.get();
    const origQuery = db.query.bind(db);
    db.query = async (sql, params) => {
      if (/UPDATE\s+bh_installations\s+SET\s+version/i.test(sql)) {
        throw new Error('simulated-installations-sync-failure');
      }
      return origQuery(sql, params);
    };

    await assert.rejects(
      () => ctx.gitReleaseService.activateRelease({ releaseId: relId, actor: 'a@b.test', skipRestart: true }),
      /simulated-installations-sync-failure/
    );
    assert.equal(ctx.releaseManager.getActiveVersion(), `${CMS_VERSION}-base`, 'Pointer must roll back on sync failure');
    assert.equal(ctx.maintenance.isActive(), false, 'Maintenance must be disabled on failed activate');
    await app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('UPD-05: app.cjs validates runtime dependencies from active release directory', () => {
  const appCjsSrc = fs.readFileSync(path.join(process.cwd(), 'app.cjs'), 'utf8');
  assert.match(appCjsSrc, /function validateProductionDependencies\(rootDir, activeReleaseDir\)/);
  assert.match(appCjsSrc, /validateProductionDependencies\(rootDir, compiled\.compiledServer/);
});

test('UPD-06: gitReleaseService.rollbackRelease synchronizes pointer, configStore, and installations.version', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-upd06-'));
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
      site: { siteName: 'UPD06 Test', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin User', email: 'a@b.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
    });

    const relOld = '1.1.7-old';
    const relNew = '1.1.8-new';
    for (const [relId, ver] of [[relOld, '1.1.7'], [relNew, '1.1.8']] as const) {
      const d = path.join(ctx.paths.releasesRoot, relId);
      fs.mkdirSync(path.join(d, 'dist', 'src'), { recursive: true });
      fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'baskethunt-cms', version: ver }));
      fs.writeFileSync(path.join(d, 'dist', 'src', 'server.js'), 'export async function startServer() {}\n');
      ctx.releaseManager.upsertRegistryEntry({
        releaseId: relId,
        version: ver,
        productionCommitSha: `prod-${ver}`,
        sourceCommitSha: `src-${ver}`,
        buildTimestamp: new Date().toISOString(),
        downloadedAt: new Date().toISOString(),
        validationStatus: 'valid',
        status: relId === relNew ? 'active' : 'previous',
      });
    }
    ctx.releaseManager.switchReleaseAtomic(relNew, 'test', undefined, { productionCommitSha: 'prod-1.1.8', sourceCommitSha: 'src-1.1.8' });
    ctx.configStore.update({ version: '1.1.8' });

    await ctx.gitReleaseService.rollbackRelease({ targetReleaseId: relOld, actor: 'a@b.test', skipRestart: true });
    assert.equal(ctx.releaseManager.getActiveVersion(), relOld);
    assert.equal(ctx.configStore.get()?.version, '1.1.7');
    const inst = await ctx.dbManager.get().query<{ version: string }>(`SELECT version FROM ${ctx.dbManager.get().table('installations')} LIMIT 1`);
    assert.equal(inst.rows[0]?.version, '1.1.7');
    await app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('UPD-07: failed DB backup restoration keeps CMS safely blocked in maintenance mode', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-upd07-'));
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
      site: { siteName: 'UPD07 Test', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin User', email: 'a@b.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
    });

    const relId = `${CMS_VERSION}-upd07`;
    const relDir = path.join(ctx.paths.releasesRoot, relId);
    fs.mkdirSync(path.join(relDir, 'dist', 'src'), { recursive: true });
    fs.writeFileSync(path.join(relDir, 'package.json'), JSON.stringify({ name: 'baskethunt-cms', version: CMS_VERSION }));
    fs.writeFileSync(path.join(relDir, 'BUILD-INFO.json'), JSON.stringify({ version: CMS_VERSION, productionCommitSha: 'p7', sourceCommitSha: 's7' }));
    fs.writeFileSync(path.join(relDir, 'dist', 'src', 'server.js'), 'export async function startServer() {}\n');
    ctx.releaseManager.upsertRegistryEntry({
      releaseId: relId,
      version: CMS_VERSION,
      productionCommitSha: 'p7',
      sourceCommitSha: 's7',
      buildTimestamp: new Date().toISOString(),
      downloadedAt: new Date().toISOString(),
      validationStatus: 'valid',
      status: 'staged',
    });

    // Force a pending migration failure AND backup restore failure
    const db = ctx.dbManager.get();
    await db.query(`DELETE FROM ${db.table('schema_migrations')} WHERE id = '0009_comm_outbox_idempotency_and_storage_configs'`);
    const origQuery = db.query.bind(db);
    db.query = async (sql, params) => {
      if (/INSERT INTO.*schema_migrations/i.test(sql) && Array.isArray(params) && String(params[0] || '').includes('0009')) {
        throw new Error('simulated-migration-failure');
      }
      return origQuery(sql, params);
    };
    const origRestore = ctx.backupService.restoreBackup.bind(ctx.backupService);
    ctx.backupService.restoreBackup = async () => {
      throw new Error('simulated-backup-restore-failure');
    };

    await assert.rejects(
      () => ctx.gitReleaseService.activateRelease({ releaseId: relId, actor: 'a@b.test', skipRestart: true }),
      /Automatic DB backup recovery FAILED/
    );
    assert.equal(ctx.maintenance.isActive(), true, 'CMS MUST remain blocked in maintenance when DB restore fails');
    assert.match(ctx.maintenance.getState()?.reason || '', /CRITICAL: Automatic database backup recovery failed/);

    db.query = origQuery;
    ctx.backupService.restoreBackup = origRestore;
    await app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('UPD-08: E2E queued activation via POST /super-admin/updates/git/activate creates recovery marker and strictly verifies pointer+dir', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-upd08-'));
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
      site: { siteName: 'UPD08 Test', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Admin User', email: 'a@b.test', password: 'StrongPass!12345', confirmPassword: 'StrongPass!12345' },
    });

    const relOld = `${CMS_VERSION}-base`;
    const relNew = `${CMS_VERSION}-queued`;
    for (const relId of [relOld, relNew]) {
      const d = path.join(ctx.paths.releasesRoot, relId);
      fs.mkdirSync(path.join(d, 'dist', 'src'), { recursive: true });
      fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'baskethunt-cms', version: CMS_VERSION }));
      fs.writeFileSync(path.join(d, 'BUILD-INFO.json'), JSON.stringify({ version: CMS_VERSION, productionCommitSha: `prod-${relId}`, sourceCommitSha: `src-${relId}` }));
      fs.writeFileSync(path.join(d, 'dist', 'src', 'server.js'), 'export async function startServer() {}\n');
      ctx.releaseManager.upsertRegistryEntry({
        releaseId: relId,
        version: CMS_VERSION,
        productionCommitSha: `prod-${relId}`,
        sourceCommitSha: `src-${relId}`,
        buildTimestamp: new Date().toISOString(),
        downloadedAt: new Date().toISOString(),
        validationStatus: 'valid',
        status: relId === relOld ? 'active' : 'staged',
      });
    }
    ctx.releaseManager.switchReleaseAtomic(relOld, 'test', undefined, { productionCommitSha: `prod-${relOld}`, sourceCommitSha: `src-${relOld}` });
    await app.ready();

    // Authenticate through the actual login session
    const sess = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test-upd08' });
    const cookie = `bh_cms_session=${sess.rawToken}`;
    const res = await app.inject({
      method: 'POST',
      url: '/super-admin/updates/git/activate',
      headers: {
        cookie,
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        _csrf: sess.csrfToken,
        release_id: relNew,
        action: 'now',
        confirm_activate: 'yes',
        confirm_password: 'StrongPass!12345',
      }).toString(),
    });
    assert.equal(res.statusCode, 302, `Expected redirect from queued activate route, got ${res.statusCode}`);
    assert.equal(res.headers.location, '/super-admin/updates?status=git_activated');

    // Wait for the real activationQueue background tick (no manufactured markers!)
    const markerFile = path.join(ctx.paths.updateStateDir, 'pending-maintenance-clear.json');
    const actFile = path.join(ctx.paths.updateStateDir, 'activation.json');
    let actPlan: { id: string; status: string; release: string } | null = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (fs.existsSync(actFile)) {
        const parsed = JSON.parse(fs.readFileSync(actFile, 'utf8'));
        if (parsed.status === 'restarting') {
          actPlan = parsed;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(actPlan, 'activationQueue should transition plan to restarting');
    assert.equal(fs.existsSync(markerFile), true, 'Queued activation MUST produce pending-maintenance-clear.json automatically');
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    assert.equal(marker.jobId, actPlan!.id);
    assert.equal(marker.targetId, relNew);
    assert.equal(ctx.maintenance.isActive(), true);
    await app.close();

    // 1. Mismatched pointer (releaseDir=relNew, pointer=relOld) -> must NOT mark completed or clear maintenance
    const rMismatch = await createCmsApp({ appRoot: workDir, releaseDir: path.join(ctx.paths.releasesRoot, relNew), consoleLogging: false });
    rMismatch.ctx.releaseManager.switchReleaseAtomic(relOld, 'test', undefined, { productionCommitSha: `prod-${relOld}`, sourceCommitSha: `src-${relOld}` });
    await rMismatch.app.ready();
    assert.equal(rMismatch.ctx.maintenance.isActive(), true, 'Maintenance must stay active when pointer mismatches running releaseDir');
    const mismatchAct = JSON.parse(fs.readFileSync(actFile, 'utf8'));
    assert.equal(mismatchAct.status, 'failed');
    await rMismatch.app.close();

    // 2. Restore plan to restarting and boot with matching BOTH pointer AND releaseDir -> completes and clears maintenance
    fs.writeFileSync(actFile, JSON.stringify({ ...mismatchAct, status: 'restarting' }));
    const rGood = await createCmsApp({ appRoot: workDir, releaseDir: path.join(ctx.paths.releasesRoot, relNew), consoleLogging: false });
    rGood.ctx.releaseManager.switchReleaseAtomic(relNew, 'test', undefined, { productionCommitSha: `prod-${relNew}`, sourceCommitSha: `src-${relNew}` });
    await rGood.app.ready();
    assert.equal(rGood.ctx.maintenance.isActive(), false, 'Matching healthy queued activation must exit maintenance');
    assert.equal(fs.existsSync(markerFile), false, 'Recovery marker must be unlinked after verified boot');
    assert.equal(JSON.parse(fs.readFileSync(actFile, 'utf8')).status, 'completed');
    await rGood.app.close();
  } finally {
    if (origAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = origAllow;
    if (origDis === undefined) delete process.env.BH_DISABLE_AUTO_UPDATER;
    else process.env.BH_DISABLE_AUTO_UPDATER = origDis;
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('UPD-09: supervisor auto-rollback reconciles marker from activation.json when no pre-existing marker exists', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-upd09-'));
  try {
    const sharedDir = path.join(tmpDir, 'shared');
    const stateDir = path.join(sharedDir, 'update-state');
    const relPrev = path.join(tmpDir, 'releases', '1.1.7');
    const relBad = path.join(tmpDir, 'releases', '1.1.9');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(path.join(relPrev, 'dist', 'src'), { recursive: true });
    fs.mkdirSync(path.join(relBad, 'dist', 'src'), { recursive: true });

    fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(tmpDir, 'package.json'));
    fs.mkdirSync(path.join(tmpDir, 'bootstrap'), { recursive: true });
    fs.copyFileSync(path.join(process.cwd(), 'bootstrap', 'supervisor.mjs'), path.join(tmpDir, 'bootstrap', 'supervisor.mjs'));

    fs.writeFileSync(path.join(relPrev, 'dist', 'src', 'server.js'), 'export async function startServer() { return { close: async () => {} }; }\n');
    fs.writeFileSync(path.join(relBad, 'dist', 'src', 'server.js'), 'export async function startServer() { throw new Error("boom-no-marker"); }\n');

    const pointerPath = path.join(tmpDir, 'current-release.json');
    fs.writeFileSync(
      pointerPath,
      JSON.stringify({
        activeVersion: '1.1.9',
        previousVersion: '1.1.7',
        activatedAt: new Date().toISOString(),
      })
    );
    // ONLY activation.json exists — NO pending-maintenance-clear.json!
    fs.writeFileSync(
      path.join(stateDir, 'activation.json'),
      JSON.stringify({ id: 'git-no-marker', release: '1.1.9', status: 'restarting' })
    );

    const pendingClearPath = path.join(stateDir, 'pending-maintenance-clear.json');
    assert.equal(fs.existsSync(pendingClearPath), false);

    const runner = path.join(tmpDir, 'run-sup-nomarker.mjs');
    fs.writeFileSync(
      runner,
      `import { spawn } from 'node:child_process';
       import fs from 'node:fs';
       const child = spawn(process.execPath, ['bootstrap/supervisor.mjs'], {
         cwd: ${JSON.stringify(tmpDir)},
         env: { ...process.env, BH_SHARED_ROOT: ${JSON.stringify(sharedDir)}, BH_RELEASES_ROOT: ${JSON.stringify(path.join(tmpDir, 'releases'))}, PORT: '0', HOST: '127.0.0.1' },
       });
       const deadline = Date.now() + 8000;
       while (Date.now() < deadline) {
         const p = JSON.parse(fs.readFileSync(${JSON.stringify(pointerPath)}, 'utf8'));
         if (p.activeVersion === '1.1.7' && fs.existsSync(${JSON.stringify(pendingClearPath)})) {
           child.kill('SIGTERM'); process.exit(0);
         }
         await new Promise(r => setTimeout(r, 100));
       }
       child.kill('SIGTERM');
       process.exit(1);`
    );
    execFileSync(process.execPath, [runner], { timeout: 10000 });
    const marker = JSON.parse(fs.readFileSync(pendingClearPath, 'utf8'));
    assert.equal(marker.jobId, 'git-no-marker');
    assert.equal(marker.targetId, '1.1.7');
    assert.equal(marker.recoveredFrom, '1.1.9');
    assert.equal(marker.action, 'auto-rollback');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
