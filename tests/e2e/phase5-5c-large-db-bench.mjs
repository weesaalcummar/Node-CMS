#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5C Large Database Scalability Benchmark
 *
 * Seeds realistic enterprise datasets of:
 *   1,000 / 10,000 / 100,000 / 1,000,000 records
 * Uses products + SKUs + customer details + inventory + decimal prices + Unicode names + JSON metadata + tenant IDs.
 * Continuously samples Peak RSS, Peak Heap, CPU time, Event-Loop Delay, temp disk, compression ratio, throughput,
 * and verifies COMPLETE dataset integrity with deterministic streaming SHA-256 before & after restoration.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const DB_ENGINE = process.env.DB_ENGINE || 'sqlite';
const SIZES = (process.env.BENCH_SIZES || '1000,10000,100000').split(',').map((s) => Number(s.trim())).filter((n) => n > 0);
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

async function computeTableStreamDigest(db, tbl) {
  const hash = crypto.createHash('sha256');
  let count = 0;
  const q = db.driver === 'mariadb' ? `\`${tbl}\`` : `"${tbl}"`;
  const push = (rows) => {
    for (const r of rows) {
      hash.update(`${r.id}|${r.tenant_id}|${r.sku}|${r.name}|${r.price}|${r.stock_qty}|${r.customer_email}|${r.meta_json}\n`);
      count++;
    }
  };
  if (typeof db.streamTableRows === 'function') {
    await db.streamTableRows(tbl, 2000, push);
  } else {
    push(await db.dumpTableRows(tbl));
  }
  return { count, sha256: hash.digest('hex') };
}

async function seedDataset(db, tbl, rowCount) {
  const isMaria = db.driver === 'mariadb';
  const q = (n) => (isMaria ? `\`${n}\`` : `"${n}"`);
  if (isMaria) {
    await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(tbl)} (
      id INT PRIMARY KEY,
      tenant_id VARCHAR(32) NOT NULL,
      sku VARCHAR(48) NOT NULL,
      name VARCHAR(180) NOT NULL,
      price DECIMAL(12,4) NOT NULL,
      stock_qty INT NOT NULL,
      customer_email VARCHAR(160) NOT NULL,
      meta_json TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      INDEX idx_bench_tenant_sku (tenant_id, sku)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  } else {
    await db.executeDdl(`CREATE TABLE IF NOT EXISTS ${q(tbl)} (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      name TEXT NOT NULL,
      price TEXT NOT NULL,
      stock_qty INTEGER NOT NULL,
      customer_email TEXT NOT NULL,
      meta_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);
    await db.executeDdl(`CREATE INDEX IF NOT EXISTS idx_${tbl}_tenant_sku ON ${q(tbl)} (tenant_id, sku)`);
  }

  const now = '2026-12-31T00:00:00.000Z';
  const names = ['Enterprise Widget Pro', 'प्रो उत्पाद पैक', '高端企业组件', 'مكون المؤسسة', 'Café Filter Kit'];
  const batchSize = isMaria ? 500 : 100; // stay safely under SQLite 999 bind limit (9 cols * 100 = 900)
  const txInterval = isMaria ? 5000 : 10000;
  let inTx = false;
  let txRows = 0;

  await db.beginTransaction();
  inTx = true;
  try {
    for (let i = 1; i <= rowCount; i += batchSize) {
      const end = Math.min(i + batchSize - 1, rowCount);
      const count = end - i + 1;
      const ph = new Array(count).fill('(?,?,?,?,?,?,?,?,?)').join(',');
      const vals = new Array(count * 9);
      let k = 0;
      for (let id = i; id <= end; id++) {
        vals[k++] = id;
        vals[k++] = id % 2 === 0 ? 'tn_alpha' : 'tn_beta';
        vals[k++] = `SKU-${String(id).padStart(7, '0')}`;
        vals[k++] = `${names[id % names.length]} #${id}`;
        vals[k++] = ((id % 9999) + 0.125).toFixed(4);
        vals[k++] = (id * 7) % 500;
        vals[k++] = `cust${id % 5000}@example.com`;
        vals[k++] = `{"tier":${id % 4},"v":1,"active":true}`;
        vals[k++] = now;
      }
      await db.query(`INSERT INTO ${q(tbl)} (id, tenant_id, sku, name, price, stock_qty, customer_email, meta_json, created_at) VALUES ${ph}`, vals);
      txRows += count;
      if (txRows >= txInterval && end < rowCount) {
        await db.commit();
        await db.beginTransaction();
        txRows = 0;
      }
    }
    if (inTx) await db.commit();
  } catch (err) {
    if (inTx) { try { await db.rollback(); } catch {} }
    throw err;
  }
}

async function runSingleSize(rowCount) {
  const { createCmsApp } = await import('../../dist/src/core/app-factory.js');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-55c-bench-${DB_ENGINE}-${rowCount}-`));
  const appRoot = path.join(workDir, 'app');
  fs.mkdirSync(appRoot, { recursive: true });
  for (const d of ['views', 'public', 'dist', 'bootstrap', 'migrations']) {
    if (fs.existsSync(path.join(process.cwd(), d))) fs.symlinkSync(path.join(process.cwd(), d), path.join(appRoot, d));
  }
  fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(appRoot, 'package.json'));

  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_REQUIRE_INSTALL_TOKEN = 'false';

  const prefix = `b5c_${rowCount}_`;
  let dbPayload = { driver: 'sqlite', prefix };
  let isolatedDbName = null;
  let adminConn = null;
  if (DB_ENGINE === 'mariadb' || DB_ENGINE === 'mysql') {
    const urlStr = DB_ENGINE === 'mariadb' ? process.env.TEST_MARIADB_URL : process.env.TEST_MYSQL_URL;
    if (!urlStr) throw new Error(`Missing TEST_${DB_ENGINE.toUpperCase()}_URL`);
    const u = parseDbUrl(urlStr);
    isolatedDbName = `bh_bench_${rowCount}_${crypto.randomBytes(2).toString('hex')}`;
    const mysql = await import('mysql2/promise');
    adminConn = await mysql.createConnection({ host: u.host, port: u.port, user: u.user, password: u.password });
    await adminConn.query(`CREATE DATABASE IF NOT EXISTS \`${isolatedDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    dbPayload = { driver: 'mariadb', host: u.host, port: u.port, user: u.user, password: u.password, database: isolatedDbName, prefix };
  }

  const { app, ctx } = await createCmsApp({ appRoot, skipAutoReload: true });
  let peakRss = 0;
  let peakHeap = 0;
  let peakTmpBytes = 0;
  const sampleMem = () => {
    const m = process.memoryUsage();
    if (m.rss > peakRss) peakRss = m.rss;
    if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
    const tmpDir = path.join(ctx.paths.updateStateDir, 'tmp');
    if (fs.existsSync(tmpDir)) {
      let bytes = 0;
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else { try { bytes += fs.statSync(p).size; } catch {} }
        }
      };
      walk(tmpDir);
      if (bytes > peakTmpBytes) peakTmpBytes = bytes;
    }
  };
  const memTimer = setInterval(sampleMem, 50);
  const el = monitorEventLoopDelay({ resolution: 20 });
  el.enable();

  try {
    await ctx.installerService.executeInstall({
      db: dbPayload,
      site: { siteName: `Bench ${rowCount}`, siteUrl: 'http://127.0.0.1:3000', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Bench Admin', email: 'bench@example.com', password: 'StrongPassword!2026', confirmPassword: 'StrongPassword!2026' },
    });
    const db = ctx.dbManager.get();
    const tbl = db.table('enterprise_catalog');
    await seedDataset(db, tbl, rowCount);

    const beforeDigest = await computeTableStreamDigest(db, tbl);
    assert.equal(beforeDigest.count, rowCount);

    let dbSizeBytes = 0;
    if (DB_ENGINE === 'sqlite' && fs.existsSync(ctx.paths.sqliteDbFile)) {
      dbSizeBytes = fs.statSync(ctx.paths.sqliteDbFile).size;
    } else if (adminConn && isolatedDbName) {
      await adminConn.query(`ANALYZE TABLE \`${isolatedDbName}\`.\`${tbl}\``);
      const [sz] = await adminConn.query(
        'SELECT COALESCE(SUM(data_length + index_length), 0) AS bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
        [isolatedDbName]
      );
      dbSizeBytes = Number(sz?.[0]?.bytes || 0);
    }

    // Hint GC before measuring backup/restore Peak RSS
    if (typeof global.gc === 'function') global.gc();
    peakRss = 0; peakHeap = 0; peakTmpBytes = 0; sampleMem();
    const cpu0 = process.cpuUsage();
    const tB0 = performance.now();
    const bkp = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database', createdBy: 'bench@example.com' });
    const backupMs = Math.max(1, Math.round(performance.now() - tB0));
    const cpuB = process.cpuUsage(cpu0);
    sampleMem();

    const tV0 = performance.now();
    const verifyRes = await ctx.backupService.verifyBackupById(bkp.backup_id);
    const verifyMs = Math.max(1, Math.round(performance.now() - tV0));
    assert.equal(verifyRes.ok, true);

    // Wipe table before restore
    const q = db.driver === 'mariadb' ? `\`${tbl}\`` : `"${tbl}"`;
    await db.query(`DELETE FROM ${q}`);

    const tR0 = performance.now();
    await ctx.backupService.restoreBackup(bkp.backup_id, { restoreConfig: false, preserveSessions: false });
    const restoreMs = Math.max(1, Math.round(performance.now() - tR0));
    sampleMem();

    const afterDigest = await computeTableStreamDigest(db, tbl);
    assert.equal(afterDigest.count, beforeDigest.count, `Row count mismatch: ${afterDigest.count} !== ${beforeDigest.count}`);
    assert.equal(afterDigest.sha256, beforeDigest.sha256, `Full streaming SHA-256 mismatch after restore!`);

    el.disable();
    const archiveSizeBytes = Number(bkp.size_bytes);
    const row = {
      dbEngine: DB_ENGINE,
      targetRows: rowCount,
      actualRowsBefore: beforeDigest.count,
      actualRowsAfter: afterDigest.count,
      sha256Before: beforeDigest.sha256,
      sha256After: afterDigest.sha256,
      integrityVerified: true,
      dbSizeBytes,
      archiveSizeBytes,
      compressionRatio: dbSizeBytes > 0 ? Number((dbSizeBytes / Math.max(1, archiveSizeBytes)).toFixed(2)) : null,
      backupMs,
      restoreMs,
      verifyMs,
      backupRowsPerSec: Math.round((rowCount / backupMs) * 1000),
      restoreRowsPerSec: Math.round((rowCount / restoreMs) * 1000),
      peakRssBytes: peakRss,
      peakRssMiB: Number((peakRss / 1024 / 1024).toFixed(1)),
      peakHeapMiB: Number((peakHeap / 1024 / 1024).toFixed(1)),
      peakTmpMiB: Number((peakTmpBytes / 1024 / 1024).toFixed(1)),
      backupCpuMs: Math.round((cpuB.user + cpuB.system) / 1000),
      eventLoopP95Ms: Number((el.percentile(95) / 1e6).toFixed(2)),
    };
    console.log(`[bench:${DB_ENGINE}] ✓ ${rowCount} rows: backup=${backupMs}ms (${row.backupRowsPerSec}/s), restore=${restoreMs}ms (${row.restoreRowsPerSec}/s), archive=${Math.round(archiveSizeBytes / 1024)}KiB, peakRSS=${row.peakRssMiB}MiB, peakHeap=${row.peakHeapMiB}MiB, sha256=MATCH`);
    return row;
  } finally {
    clearInterval(memTimer);
    el.disable();
    await app.close();
    if (adminConn) {
      if (isolatedDbName) await adminConn.query(`DROP DATABASE IF EXISTS \`${isolatedDbName}\``).catch(() => {});
      await adminConn.end().catch(() => {});
    }
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

async function run() {
  const reports = [];
  for (const sz of SIZES) {
    reports.push(await runSingleSize(sz));
  }
  const out = { dbEngine: DB_ENGINE, suite: 'LARGE-DB-BENCH', generatedAt: new Date().toISOString(), nodeVersion: process.version, sizes: SIZES, reports };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5c-bench-${DB_ENGINE}.json`), JSON.stringify(out, null, 2) + '\n');
  const csvHeader = 'dbEngine,targetRows,dbSizeBytes,archiveSizeBytes,compressionRatio,backupMs,restoreMs,verifyMs,backupRowsPerSec,restoreRowsPerSec,peakRssMiB,peakHeapMiB,peakTmpMiB,eventLoopP95Ms,integrityVerified';
  const csvRows = reports.map((r) => [r.dbEngine, r.targetRows, r.dbSizeBytes, r.archiveSizeBytes, r.compressionRatio ?? '', r.backupMs, r.restoreMs, r.verifyMs, r.backupRowsPerSec, r.restoreRowsPerSec, r.peakRssMiB, r.peakHeapMiB, r.peakTmpMiB, r.eventLoopP95Ms, r.integrityVerified].join(','));
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5c-bench-${DB_ENGINE}.csv`), [csvHeader, ...csvRows].join('\n') + '\n');
}

run().catch((err) => {
  console.error('[bench] Fatal:', err);
  process.exit(1);
});
