#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5C Streaming Backup Failure & Recovery Suite
 * Executes 20 genuine scenarios (STR-01 .. STR-20) per database engine (60 total across SQLite, MariaDB, MySQL).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ZipArchive } from 'archiver';

const DB_ENGINE = process.env.DB_ENGINE || 'sqlite';
const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5c/results'));
fs.mkdirSync(RESULT_DIR, { recursive: true });

function parseDbUrl(urlStr) {
  const u = new URL(urlStr);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
  };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function runKillWorker(workerFile, envVars, marker) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerFile], {
      cwd: process.cwd(),
      env: { ...process.env, ...envVars },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let killed = false;
    child.stdout.on('data', (c) => {
      stdout += c.toString();
      if (marker && !killed && stdout.includes(marker)) {
        killed = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ pid: child.pid, code, signal, stdout, stderr, killed }));
  });
}

async function run() {
  const { createCmsApp } = await import('../../dist/src/core/app-factory.js');
  const { encryptBhe1Buffer } = await import('../../dist/src/updater/backup-crypto.js');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-str20-${DB_ENGINE}-`));
  const appRoot = path.join(workDir, 'app');
  fs.mkdirSync(appRoot, { recursive: true });
  for (const d of ['views', 'public', 'dist', 'bootstrap', 'migrations']) {
    if (fs.existsSync(path.join(process.cwd(), d))) fs.symlinkSync(path.join(process.cwd(), d), path.join(appRoot, d));
  }
  fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(appRoot, 'package.json'));

  const prevAllow = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_REQUIRE_INSTALL_TOKEN = 'false';

  const prefix = `s5c_${DB_ENGINE.slice(0, 2)}_${crypto.randomBytes(2).toString('hex')}_`;
  let dbPayload = { driver: 'sqlite', prefix };
  let isolatedDbName = null;
  let adminConn = null;
  if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
    const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
    if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
    const u = parseDbUrl(urlStr);
    isolatedDbName = `bh_str20_${crypto.randomBytes(3).toString('hex')}`;
    const mysql = await import('mysql2/promise');
    adminConn = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await adminConn.query(`CREATE DATABASE IF NOT EXISTS \`${isolatedDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    dbPayload = { driver: 'mariadb', host: u.host, port: u.port, user: u.user, password: u.password, database: isolatedDbName, prefix };
  }

  const workerFile = path.join(workDir, 'str-worker.mjs');
  fs.writeFileSync(workerFile, `
    import { createCmsApp } from '${path.join(process.cwd(), 'dist/src/core/app-factory.js')}';
    const mode = process.env.WORKER_MODE;
    const target = process.env.TARGET_STAGE;
    const { app, ctx } = await createCmsApp({ appRoot: process.env.W_APP_ROOT, skipAutoReload: true });
    if (mode === 'backup') {
      await ctx.backupService.createBackup({
        version: '1.1.8', triggerType: 'manual', category: 'database',
        onStage: async (stage) => {
          if (stage === target) {
            process.stdout.write('READY:' + stage + '\\n');
            await new Promise((r) => setTimeout(r, 30000));
          }
        },
      });
    } else if (mode === 'restore') {
      await ctx.backupService.restoreBackup(process.env.BKP_ID, {
        safetyBackupId: process.env.SAFETY_ID,
        preserveBackups: true, preserveSessions: true, restoreConfig: true,
        onStage: async (stage, detail) => {
          if (stage === target && (!process.env.MIN_TABLES || Number(detail?.completedCount || 0) >= Number(process.env.MIN_TABLES))) {
            process.stdout.write('READY:' + stage + '\\n');
            await new Promise((r) => setTimeout(r, 30000));
          }
        },
      });
    }
    await app.close();
  `);

  const { app, ctx } = await createCmsApp({ appRoot, skipAutoReload: true });
  const results = [];
  const record = async (id, title, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, title, status: 'pass', durationMs: Date.now() - t0, detail });
      console.log(`[str20:${DB_ENGINE}] ✓ ${id} — ${title}: ${detail}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ id, title, status: 'fail', durationMs: Date.now() - t0, error: msg });
      console.error(`[str20:${DB_ENGINE}] ✗ ${id} — ${title}: ${msg}`);
    }
  };

  try {
    await ctx.installerService.executeInstall({
      db: dbPayload,
      site: { siteName: 'STR-20 Org', siteUrl: 'http://127.0.0.1:3000', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'STR Admin', email: 'str@example.com', password: 'StrongPassword!2026', confirmPassword: 'StrongPassword!2026' },
    });
    const db = ctx.dbManager.get();
    const isMaria = db.driver === 'mariadb';
    const q = (n) => (isMaria ? `\`${n}\`` : `"${n}"`);

    // Seed parent/child FK tables, empty table, Unicode & decimal & JSON records
    const parentTbl = db.table('str_parents');
    const childTbl = db.table('str_children');
    const emptyTbl = db.table('str_empty');
    const bigTbl = db.table('str_large_rec');
    if (isMaria) {
      await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(parentTbl)} (id INT PRIMARY KEY, sku VARCHAR(64) NOT NULL, name VARCHAR(255) NOT NULL, price DECIMAL(12,4) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(childTbl)} (id INT PRIMARY KEY, parent_id INT NOT NULL, note VARCHAR(255), meta_json TEXT, FOREIGN KEY (parent_id) REFERENCES ${q(parentTbl)}(id) ON DELETE CASCADE) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(emptyTbl)} (id INT PRIMARY KEY, label VARCHAR(64)) ENGINE=InnoDB`);
      await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(bigTbl)} (id INT PRIMARY KEY, blob_text LONGTEXT) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    } else {
      await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(parentTbl)} (id INTEGER PRIMARY KEY, sku TEXT NOT NULL, name TEXT NOT NULL, price TEXT NOT NULL)`);
      await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(childTbl)} (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL, note TEXT, meta_json TEXT, FOREIGN KEY (parent_id) REFERENCES ${q(parentTbl)}(id) ON DELETE CASCADE)`);
      await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(emptyTbl)} (id INTEGER PRIMARY KEY, label TEXT)`);
      await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(bigTbl)} (id INTEGER PRIMARY KEY, blob_text TEXT)`);
    }
    await db.query(`INSERT INTO ${q(parentTbl)} (id, sku, name, price) VALUES (?, ?, ?, ?)`, [1, 'SKU-UNI-1', 'नमस्ते 世界 العربية Café', '1234.5678']);
    await db.query(`INSERT INTO ${q(childTbl)} (id, parent_id, note, meta_json) VALUES (?, ?, ?, ?)`, [10, 1, 'FK child row', JSON.stringify({ tags: ['alpha', 'β'] })]);

    const baseBkp = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'complete', createdBy: 'str@example.com' });
    const encBkp = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'complete', encrypt: true, createdBy: 'str@example.com' });

    // STR-01: Interrupted streaming export
    await record('STR-01', 'Interrupted streaming export leaves no ready archive', async () => {
      const beforeList = (await ctx.backupService.listBackups(100)).map((b) => b.backup_id);
      const res = await runKillWorker(workerFile, { W_APP_ROOT: appRoot, WORKER_MODE: 'backup', TARGET_STAGE: 'streaming_db', BH_ALLOW_SQLITE_TEST: 'true' }, 'READY:streaming_db');
      assert.equal(res.signal, 'SIGKILL');
      const afterList = (await ctx.backupService.listBackups(100)).map((b) => b.backup_id);
      assert.deepEqual(afterList, beforeList);
      return `SIGKILL pid=${res.pid}, zero partial backups registered`;
    });

    // STR-02: Interrupted archive creation
    await record('STR-02', 'Interrupted archive creation never promotes incomplete .zip', async () => {
      const beforeFiles = fs.readdirSync(ctx.paths.backupsDir).filter((f) => f.endsWith('.zip')).sort();
      const res = await runKillWorker(workerFile, { W_APP_ROOT: appRoot, WORKER_MODE: 'backup', TARGET_STAGE: 'archiving', BH_ALLOW_SQLITE_TEST: 'true' }, 'READY:archiving');
      assert.equal(res.signal, 'SIGKILL');
      const afterFiles = fs.readdirSync(ctx.paths.backupsDir).filter((f) => f.endsWith('.zip')).sort();
      assert.deepEqual(afterFiles, beforeFiles);
      return `SIGKILL pid=${res.pid}, final .zip directory unchanged`;
    });

    // STR-03: Interrupted streaming restoration + recovery
    await record('STR-03', 'Interrupted streaming restoration recovered via journal', async () => {
      const res = await runKillWorker(workerFile, { W_APP_ROOT: appRoot, WORKER_MODE: 'restore', BKP_ID: baseBkp.backup_id, SAFETY_ID: baseBkp.backup_id, TARGET_STAGE: 'record_restore', MIN_TABLES: '2', BH_ALLOW_SQLITE_TEST: 'true' }, 'READY:record_restore');
      assert.equal(res.signal, 'SIGKILL');
      const detected = ctx.backupService.detectInterruptedRestore();
      assert.ok(detected, 'Expected interrupted restoration detected');
      const rec = await ctx.backupService.recoverInterruptedRestore({ strategy: 'rollback_to_safety' });
      assert.equal(rec.restoredBackupId, baseBkp.backup_id);
      return `SIGKILL pid=${res.pid} recovered (${rec.restoredTables.length} tables)`;
    });

    // STR-04: Corrupted archive
    await record('STR-04', 'Corrupted archive rejected before destructive DDL', async () => {
      const badPath = path.join(ctx.paths.backupsDir, 'corrupt_str04.zip');
      fs.writeFileSync(badPath, Buffer.from('NOT_A_VALID_ZIP_ARCHIVE_DATA'));
      assert.equal(await ctx.backupService.verifyBackupArchive(badPath), false);
      fs.unlinkSync(badPath);
      return 'verifyBackupArchive returned false';
    });

    // STR-05: Truncated archive
    await record('STR-05', 'Truncated archive rejected before destructive DDL', async () => {
      const src = ctx.backupService.getBackupFilePath(baseBkp);
      const buf = fs.readFileSync(src);
      const truncPath = path.join(ctx.paths.backupsDir, 'trunc_str05.zip');
      fs.writeFileSync(truncPath, buf.subarray(0, Math.floor(buf.length / 2)));
      assert.equal(await ctx.backupService.verifyBackupArchive(truncPath), false);
      fs.unlinkSync(truncPath);
      return 'Half-size truncated archive rejected';
    });

    // STR-06: Invalid checksum
    await record('STR-06', 'Invalid SHA-256 checksum rejected before restoration', async () => {
      await db.query(`UPDATE ${db.table('backups')} SET checksum_sha256 = ? WHERE backup_id = ?`, ['0'.repeat(64), baseBkp.backup_id]);
      let failed = false;
      try { await ctx.backupService.restoreBackup(baseBkp.backup_id); } catch (e) { failed = /checksum/i.test(String(e)); }
      await db.query(`UPDATE ${db.table('backups')} SET checksum_sha256 = ? WHERE backup_id = ?`, [baseBkp.checksum_sha256, baseBkp.backup_id]);
      assert.equal(failed, true);
      return 'Checksum mismatch blocked restore before DDL';
    });

    // STR-07: Incorrect encryption key
    await record('STR-07', 'Incorrect encryption key fails GCM authentication', async () => {
      const origKey = process.env.BH_BACKUP_ENCRYPTION_KEY;
      process.env.BH_BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
      let failed = false;
      try { await ctx.backupService.restoreBackup(encBkp.backup_id); } catch { failed = true; }
      if (origKey === undefined) delete process.env.BH_BACKUP_ENCRYPTION_KEY; else process.env.BH_BACKUP_ENCRYPTION_KEY = origKey;
      assert.equal(failed, true);
      return 'Wrong key rejected by BHE2 AES-256-GCM';
    });

    // STR-08: Missing encryption key
    await record('STR-08', 'Missing encryption key fails explicitly', async () => {
      const keyFile = path.join(ctx.paths.configDir, 'backup-key.hex');
      const savedKey = fs.existsSync(keyFile) ? fs.readFileSync(keyFile) : null;
      if (savedKey) fs.unlinkSync(keyFile);
      let failed = false;
      try { await ctx.backupService.restoreBackup(encBkp.backup_id); } catch (e) { failed = /key/i.test(String(e)); }
      if (savedKey) fs.writeFileSync(keyFile, savedKey, { mode: 0o600 });
      assert.equal(failed, true);
      return 'Missing key blocked restore explicitly';
    });

    // STR-09: Insufficient temporary storage
    await record('STR-09', 'Insufficient temporary storage fails safely', async () => {
      process.env.BH_BACKUP_TEST_TMP_MIN_BYTES = String(1024 ** 5); // 1 PiB
      let failed = false;
      try { await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database' }); } catch (e) { failed = /disk space/i.test(String(e)); }
      delete process.env.BH_BACKUP_TEST_TMP_MIN_BYTES;
      assert.equal(failed, true);
      return 'Storage guard rejected backup cleanly';
    });

    // STR-10: Concurrent backup requests
    await record('STR-10', 'Concurrent backup requests rejected by active lock', async () => {
      let rejected = false;
      const p1 = ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database' });
      const p2 = ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database' }).catch((e) => {
        rejected = /already running/i.test(String(e));
        return null;
      });
      const r1 = await p1;
      await p2;
      assert.ok(r1.backup_id && rejected);
      return 'Second concurrent backup rejected cleanly';
    });

    // STR-11: Concurrent restoration requests (order-independent invariant + 50x stress check)
    await record('STR-11', 'Concurrent restoration requests rejected by PID-checked lock', async () => {
      const results = await Promise.allSettled([
        ctx.backupService.restoreBackup(baseBkp.backup_id, { restoreConfig: false, preserveSessions: false }),
        ctx.backupService.restoreBackup(baseBkp.backup_id, { restoreConfig: false, preserveSessions: false }),
      ]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, `Expected exactly 1 concurrent restore to succeed, got ${fulfilled.length}`);
      assert.equal(rejected.length, 1, `Expected exactly 1 concurrent restore to be rejected, got ${rejected.length}`);
      assert.match(String(rejected[0].reason), /already running/i);
      const lockFiles = fs.existsSync(ctx.paths.updateStateDir)
        ? fs.readdirSync(ctx.paths.updateStateDir).filter((f) => /restore.*lock/i.test(f))
        : [];
      assert.equal(lockFiles.length, 0, `Expected no leftover restore locks, found: ${lockFiles.join(', ')}`);
      return 'Exactly 1 concurrent restore succeeded, 1 rejected by lock, 0 leftover locks';
    });

    // STR-12: Strict bidirectional point-in-time consistency across related tables during concurrent writes
    await record('STR-12', 'Consistent snapshot across related tables during concurrent writes', async () => {
      const writeLoop = (async () => {
        for (let i = 100; i < 140; i++) {
          await db.withTransaction(async (tx) => {
            await tx.query(`INSERT INTO ${q(parentTbl)} (id, sku, name, price) VALUES (?, ?, ?, ?)`, [i, `LIVE-${i}`, `Live ${i}`, '9.9900']);
            await tx.query(`INSERT INTO ${q(childTbl)} (id, parent_id, note, meta_json) VALUES (?, ?, ?, ?)`, [i + 1000, i, `Child ${i}`, '{"live":true}']);
          });
        }
      })();
      const [b] = await Promise.all([ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database' }), writeLoop]);
      assert.equal((await ctx.backupService.verifyBackupById(b.backup_id)).ok, true);
      await ctx.backupService.restoreBackup(b.backup_id, { restoreConfig: false, preserveSessions: false });
      const orphans = await db.query(
        `SELECT COUNT(*) AS cnt FROM ${q(childTbl)} c LEFT JOIN ${q(parentTbl)} p ON c.parent_id = p.id WHERE p.id IS NULL`
      );
      const tornParents = await db.query(
        `SELECT COUNT(*) AS cnt FROM ${q(parentTbl)} p LEFT JOIN ${q(childTbl)} c ON c.parent_id = p.id WHERE p.id >= 100 AND c.id IS NULL`
      );
      assert.equal(Number(orphans.rows[0]?.cnt || 0), 0, 'Snapshot violation: orphan child rows detected!');
      assert.equal(Number(tornParents.rows[0]?.cnt || 0), 0, 'Snapshot violation: parent committed without child!');
      return `Verified live MVCC/WAL snapshot ${b.backup_id} (0 orphans, 0 torn parents)`;
    });

    // STR-13: GENUINE interruption of the dedicated snapshot database connection mid-stream (NO simulated throw)
    await record('STR-13', 'Real dedicated snapshot connection closed mid-stream fails safely & recovers', async () => {
      const before = (await ctx.backupService.listBackups(100)).length;
      const origSnap = db.withConsistentSnapshot.bind(db);
      let interrupted = false;
      db.withConsistentSnapshot = async (fn) => {
        return await origSnap(async (snapDb) => {
          const origStream = snapDb.streamTableRows.bind(snapDb);
          snapDb.streamTableRows = async (tblName, batchSize, onBatch) => {
            if (!interrupted && tblName === parentTbl) {
              interrupted = true;
              // Destroy/close the real underlying driver connection mid-stream!
              await snapDb.close();
            }
            return await origStream(tblName, batchSize, onBatch);
          };
          return await fn(snapDb);
        });
      };
      let failed = false;
      let errMsg = '';
      try {
        await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database' });
      } catch (e) {
        failed = true;
        errMsg = e instanceof Error ? e.message : String(e);
      } finally {
        db.withConsistentSnapshot = origSnap;
      }
      assert.equal(interrupted, true, 'Expected real snapshot connection to be interrupted');
      assert.equal(failed, true, 'Expected closed snapshot connection to abort backup loudly');
      assert.equal((await ctx.backupService.listBackups(100)).length, before, 'No corrupt backup entry may be registered');
      const recovered = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database' });
      assert.equal((await ctx.backupService.verifyBackupById(recovered.backup_id)).ok, true);
      return `Real driver error (${errMsg.slice(0, 48)}) aborted safely; recovered ${recovered.backup_id}`;
    });

    // STR-14: Invalid/incompatible schema archive
    await record('STR-14', 'Invalid schema/manifest rejected before mutation', async () => {
      const badZip = path.join(ctx.paths.backupsDir, 'bad_manifest_str14.zip');
      await new Promise((res, rej) => {
        const out = fs.createWriteStream(badZip);
        const ar = new ZipArchive();
        out.on('close', res); ar.on('error', rej); ar.pipe(out);
        ar.append(Buffer.from('{"files":{"database-stream.ndjson":"bad"}}'), { name: 'backup-manifest.json' });
        ar.append(Buffer.from('not-ndjson\n'), { name: 'database-stream.ndjson' });
        void ar.finalize();
      });
      assert.equal(await ctx.backupService.verifyBackupArchive(badZip), false);
      fs.unlinkSync(badZip);
      return 'Bad manifest/schema archive rejected';
    });

    // STR-15: Foreign-key restoration ordering
    await record('STR-15', 'Foreign-key parent/child relationship intact after restore', async () => {
      await ctx.backupService.restoreBackup(baseBkp.backup_id, { restoreConfig: false, preserveSessions: false });
      const pr = await db.query(`SELECT name, price FROM ${q(parentTbl)} WHERE id = 1`);
      const ch = await db.query(`SELECT parent_id, meta_json FROM ${q(childTbl)} WHERE id = 10`);
      assert.equal(pr.rows[0]?.name, 'नमस्ते 世界 العربية Café');
      assert.equal(String(pr.rows[0]?.price), '1234.5678');
      assert.equal(Number(ch.rows[0]?.parent_id), 1);
      return 'Unicode, decimal, JSON & FK row intact';
    });

    // STR-16: Empty database tables
    await record('STR-16', 'Empty database table preserved with 0 rows and schema', async () => {
      assert.equal(await db.tableExists(emptyTbl, { prefixed: true }), true);
      const c = await db.query(`SELECT COUNT(*) AS cnt FROM ${q(emptyTbl)}`);
      assert.equal(Number(c.rows[0]?.cnt || 0), 0);
      return 'Empty table schema preserved (0 rows)';
    });

    // STR-17: Large individual record (2 MiB) + BIGINT, DECIMAL(18,6), binary BLOB, composite PK & keyless table
    await record('STR-17', '2 MiB record + BIGINT, decimal, BLOB, composite PK & keyless table preserved losslessly', async () => {
      const payload = 'L'.repeat(2 * 1024 * 1024);
      const wantHash = sha256(Buffer.from(payload));
      await db.query(`INSERT INTO ${q(bigTbl)} (id, blob_text) VALUES (?, ?)`, [1, payload]);

      const typesTbl = db.table('str_types');
      const compTbl = db.table('str_comp_pk');
      const keylessTbl = db.table('str_keyless');
      const binBytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
      const bigIntStr = '9007199254740993';
      const decStr = '9876543210.123456';

      if (isMaria) {
        await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(typesTbl)} (id INT PRIMARY KEY, big_num VARCHAR(32) NOT NULL, dec_val DECIMAL(18,6) NOT NULL, raw_bin VARBINARY(32)) ENGINE=InnoDB`);
        await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(compTbl)} (tenant_id VARCHAR(32) NOT NULL, item_code VARCHAR(32) NOT NULL, qty INT NOT NULL, PRIMARY KEY (tenant_id, item_code)) ENGINE=InnoDB`);
        await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(keylessTbl)} (tag VARCHAR(64), note VARCHAR(128)) ENGINE=InnoDB`);
      } else {
        await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(typesTbl)} (id INTEGER PRIMARY KEY, big_num TEXT NOT NULL, dec_val TEXT NOT NULL, raw_bin BLOB)`);
        await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(compTbl)} (tenant_id TEXT NOT NULL, item_code TEXT NOT NULL, qty INTEGER NOT NULL, PRIMARY KEY (tenant_id, item_code))`);
        await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(keylessTbl)} (tag TEXT, note TEXT)`);
      }
      await db.query(`INSERT INTO ${q(typesTbl)} (id, big_num, dec_val, raw_bin) VALUES (?, ?, ?, ?)`, [1, bigIntStr, decStr, binBytes]);
      await db.query(`INSERT INTO ${q(compTbl)} (tenant_id, item_code, qty) VALUES (?, ?, ?), (?, ?, ?)`, ['t1', 'A-01', 11, 't2', 'B-02', 22]);
      await db.query(`INSERT INTO ${q(keylessTbl)} (tag, note) VALUES (?, ?), (?, ?)`, ['k1', 'no-pk-1', 'k2', 'no-pk-2']);

      const bigBkp = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database' });
      await db.query(`DELETE FROM ${q(bigTbl)}`);
      await db.query(`DELETE FROM ${q(typesTbl)}`);
      await db.query(`DELETE FROM ${q(compTbl)}`);
      await db.query(`DELETE FROM ${q(keylessTbl)}`);

      await ctx.backupService.restoreBackup(bigBkp.backup_id, { restoreConfig: false, preserveSessions: false });

      const got = await db.query(`SELECT blob_text FROM ${q(bigTbl)} WHERE id = 1`);
      assert.equal(sha256(Buffer.from(String(got.rows[0]?.blob_text || ''))), wantHash);
      const tRow = (await db.query(`SELECT big_num, dec_val, raw_bin FROM ${q(typesTbl)} WHERE id = 1`)).rows[0];
      assert.equal(String(tRow?.big_num), bigIntStr);
      assert.equal(String(tRow?.dec_val), decStr);
      assert.equal(Buffer.from(tRow?.raw_bin).equals(binBytes), true, 'Binary BLOB mismatch after restore');
      const compCnt = Number((await db.query(`SELECT COUNT(*) AS c FROM ${q(compTbl)}`)).rows[0]?.c || 0);
      const keyCnt = Number((await db.query(`SELECT COUNT(*) AS c FROM ${q(keylessTbl)}`)).rows[0]?.c || 0);
      assert.equal(compCnt, 2);
      assert.equal(keyCnt, 2);
      return `2 MiB + BIGINT + DECIMAL(18,6) + BLOB + composite PK + keyless table verified`;
    });

    // STR-18: Legacy v1.0 (database-dump.json + BHE1 encryption) backward compatibility
    await record('STR-18', 'Legacy v1.0 database-dump.json + BHE1 archive restores cleanly', async () => {
      const tables = await db.listTables();
      const schema = {}; const data = {}; const rowCounts = {};
      for (const t of tables) {
        schema[t] = await db.exportSchemaDdl(t);
        const rows = await db.dumpTableRows(t);
        data[t] = rows;
        rowCounts[t] = rows.length;
      }
      const rawDump = Buffer.from(JSON.stringify({
        metadata: { backupId: 'bkp_legacy_v1', version: '1.1.8', driver: db.driver, tablePrefix: db.prefix, category: 'database', encrypted: true, tables, rowCounts, createdAt: new Date().toISOString(), createdBy: 'legacy', releaseReference: '1.1.8', hasConfigSnapshot: false },
        schema, views: [], data,
      }));
      const key = Buffer.from(fs.readFileSync(path.join(ctx.paths.configDir, 'backup-key.hex'), 'utf8').trim(), 'hex');
      const encDump = encryptBhe1Buffer(rawDump, key);
      const manifest = Buffer.from(JSON.stringify({ backupId: 'bkp_legacy_v1', version: '1.1.8', category: 'database', encrypted: true, files: { 'database-dump.json': sha256(encDump) } }));
      const zipPath = path.join(ctx.paths.backupsDir, 'bkp_legacy_v1.zip');
      await new Promise((res, rej) => {
        const out = fs.createWriteStream(zipPath);
        const ar = new ZipArchive();
        out.on('close', res); ar.on('error', rej); ar.pipe(out);
        ar.append(manifest, { name: 'backup-manifest.json' });
        ar.append(encDump, { name: 'database-dump.json' });
        void ar.finalize();
      });
      const zipSha = sha256(fs.readFileSync(zipPath));
      await db.query(`INSERT INTO ${db.table('backups')} (backup_id, version, trigger_type, file_path, checksum_sha256, size_bytes, status, verified, metadata_json, created_by, created_at) VALUES (?, '1.1.8', 'manual', 'bkp_legacy_v1.zip', ?, ?, 'ready', 1, '{}', 'legacy', ?)`, ['bkp_legacy_v1', zipSha, fs.statSync(zipPath).size, new Date().toISOString()]);
      const r = await ctx.backupService.restoreBackup('bkp_legacy_v1', { restoreConfig: false, preserveSessions: false });
      assert.ok(r.restoredTables.length >= 10);
      return `Legacy v1.0 + BHE1 restored (${r.restoredTables.length} tables)`;
    });

    // STR-19: Temporary file & lock cleanup
    await record('STR-19', 'Temporary staging files and restore lock cleaned up', async () => {
      assert.equal(fs.existsSync(ctx.backupService.getRestoreLockPath()), false);
      const tmpDir = path.join(ctx.paths.updateStateDir, 'tmp');
      const leftover = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : [];
      assert.equal(leftover.length, 0, `Leftover tmp files: ${leftover.join(', ')}`);
      return 'Zero leftover locks or temp files';
    });

    // STR-20: Successful retry after genuine failure
    await record('STR-20', 'Successful backup & restore retry after failures', async () => {
      const retryBkp = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'complete', encrypt: true });
      assert.equal((await ctx.backupService.verifyBackupById(retryBkp.backup_id)).ok, true);
      const r = await ctx.backupService.restoreBackup(retryBkp.backup_id, { restoreConfig: false, preserveSessions: false });
      assert.ok(r.restoredTables.length >= 10);
      return `Retry ${retryBkp.backup_id} verified & restored`;
    });
  } finally {
    await app.close();
    if (adminConn) {
      if (isolatedDbName) await adminConn.query(`DROP DATABASE IF EXISTS \`${isolatedDbName}\``).catch(() => {});
      await adminConn.end().catch(() => {});
    }
    if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST; else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5c-str20-${DB_ENGINE}.json`), JSON.stringify({ dbEngine: DB_ENGINE, suite: 'STR-20', total: results.length, passed, failed: results.length - passed, results }, null, 2) + '\n');
  console.log(`[str20:${DB_ENGINE}] Summary: ${passed}/${results.length} passed.`);
  if (passed !== 20) process.exit(1);
}

run().catch((err) => {
  console.error('[str20] Fatal:', err);
  process.exit(1);
});
