#!/usr/bin/env node
/**
 * Phase 5.5D1 — Isolated-Process Streaming Backup & Restore Memory Benchmark (NO --expose-gc)
 *
 * Separates seeding (Process A), streaming backup (Process B), and streaming restore
 * + full SHA-256 integrity verification (Process C) so peak RSS reflects ONLY the actual
 * backup/restore engine memory footprint rather than the seeding script's heap high-water mark.
 * Preserves dedicated snapshot connections and full AES-256-GCM BHE2 encryption.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const repoRoot = process.cwd();
const args = process.argv.slice(2);
const getArg = (k, fb) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : fb; };
const mode = getArg('--mode', 'driver');
const workDir = getArg('--work-dir', '');
const rowCount = Number(getArg('--rows', '100000'));
const outFile = path.resolve(getArg('--out', 'docs/evidence/v1.1.9/phase-5-6/results/isolated-backup-memory-sqlite.json'));
const TBL = 'bh_bench_products';

async function openDb(dbPath) {
  const { SqliteAdapter } = await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'));
  return new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
}

async function computeDigest(db) {
  const hash = crypto.createHash('sha256');
  let count = 0;
  await db.streamTableRows(TBL, 2000, (rows) => {
    for (const r of rows) {
      hash.update(`${r.id}|${r.tenant_id}|${r.sku}|${r.name}|${r.price}|${r.stock_qty}|${r.customer_email}|${r.meta_json}\n`);
      count++;
    }
  });
  return { count, sha256: hash.digest('hex') };
}

async function runSeed() {
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const dbPath = path.join(workDir, 'private', 'data', 'bench.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = await openDb(dbPath);
  await new MigrationEngine(db, path.join(workDir, 'private', 'update-state')).runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Isolated Bench');

  await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${TBL}" (
    id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, sku TEXT NOT NULL, name TEXT NOT NULL,
    price TEXT NOT NULL, stock_qty INTEGER NOT NULL, customer_email TEXT NOT NULL,
    meta_json TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
  await db.executeDdl(`CREATE INDEX IF NOT EXISTS idx_${TBL}_t_sku ON "${TBL}" (tenant_id, sku)`);

  const now = '2026-12-31T00:00:00.000Z';
  const names = ['Enterprise Widget Pro', 'प्रो उत्पाद पैक', '高端企业组件', 'مكون المؤسسة', 'Café Filter Kit'];
  await db.beginTransaction();
  let txRows = 0;
  for (let i = 1; i <= rowCount; i += 100) {
    const end = Math.min(i + 99, rowCount);
    const n = end - i + 1;
    const ph = new Array(n).fill('(?,?,?,?,?,?,?,?,?)').join(',');
    const vals = new Array(n * 9);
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
    await db.query(`INSERT INTO "${TBL}" (id,tenant_id,sku,name,price,stock_qty,customer_email,meta_json,created_at) VALUES ${ph}`, vals);
    txRows += n;
    if (txRows >= 10000 && end < rowCount) {
      await db.commit();
      await db.beginTransaction();
      txRows = 0;
    }
  }
  await db.commit();
  const digest = await computeDigest(db);
  await db.close();
  fs.writeFileSync(path.join(workDir, 'seed-meta.json'), JSON.stringify({ dbPath, dbSizeBytes: fs.statSync(dbPath).size, digest }));
}

async function runBackup() {
  const { BackupService } = await import(path.join(repoRoot, 'dist/src/updater/backup-service.js'));
  const { createAppPaths } = await import(path.join(repoRoot, 'dist/src/core/paths.js'));
  const meta = JSON.parse(fs.readFileSync(path.join(workDir, 'seed-meta.json'), 'utf8'));
  const paths = createAppPaths({ appRoot: workDir, releaseDir: repoRoot });
  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'private', 'config', 'app.json'), JSON.stringify({ version: '1.1.8', database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: meta.dbPath } }));
  const db = await openDb(meta.dbPath);
  const svc = new BackupService(paths, () => db, () => 1);

  let peakRss = 0;
  let peakHeap = 0;
  const sample = () => { const m = process.memoryUsage(); if (m.rss > peakRss) peakRss = m.rss; if (m.heapUsed > peakHeap) peakHeap = m.heapUsed; };
  const t = setInterval(sample, 25);
  sample();
  const t0 = performance.now();
  const created = await svc.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database', createdBy: 'bench@example.com' });
  const backupMs = Number((performance.now() - t0).toFixed(1));
  clearInterval(t);
  sample();
  await db.close();

  fs.writeFileSync(path.join(workDir, 'backup-meta.json'), JSON.stringify({
    backupId: created.backup_id,
    archiveSizeBytes: Number(created.file_size_bytes || 0),
    backupMs,
    peakRssMiB: Number((peakRss / 1048576).toFixed(1)),
    peakHeapMiB: Number((peakHeap / 1048576).toFixed(1)),
    rowsPerSec: Math.round((rowCount / Math.max(1, backupMs)) * 1000),
  }));
}

async function runRestore() {
  const { BackupService } = await import(path.join(repoRoot, 'dist/src/updater/backup-service.js'));
  const { createAppPaths } = await import(path.join(repoRoot, 'dist/src/core/paths.js'));
  const seedMeta = JSON.parse(fs.readFileSync(path.join(workDir, 'seed-meta.json'), 'utf8'));
  const bkMeta = JSON.parse(fs.readFileSync(path.join(workDir, 'backup-meta.json'), 'utf8'));
  const paths = createAppPaths({ appRoot: workDir, releaseDir: repoRoot });
  const db = await openDb(seedMeta.dbPath);
  const svc = new BackupService(paths, () => db, () => 1);

  // Drop table so restore must genuinely recreate + stream-insert all rows
  await db.executeDdl(`DROP TABLE IF EXISTS "${TBL}"`);

  let peakRss = 0;
  let peakHeap = 0;
  const sample = () => { const m = process.memoryUsage(); if (m.rss > peakRss) peakRss = m.rss; if (m.heapUsed > peakHeap) peakHeap = m.heapUsed; };
  const t = setInterval(sample, 25);
  sample();
  const t0 = performance.now();
  await svc.restoreBackup(bkMeta.backupId, { restoreConfig: false, preserveSessions: false });
  const restoreMs = Number((performance.now() - t0).toFixed(1));
  clearInterval(t);
  sample();

  const after = await computeDigest(db);
  assert.equal(after.count, seedMeta.digest.count, 'Restored row count mismatch');
  assert.equal(after.sha256, seedMeta.digest.sha256, 'Restored SHA-256 mismatch');
  await db.close();

  fs.writeFileSync(path.join(workDir, 'restore-meta.json'), JSON.stringify({
    restoreMs,
    peakRssMiB: Number((peakRss / 1048576).toFixed(1)),
    peakHeapMiB: Number((peakHeap / 1048576).toFixed(1)),
    rowsPerSec: Math.round((rowCount / Math.max(1, restoreMs)) * 1000),
    integrityVerified: true,
    sha256: after.sha256,
  }));
}

function execChild(m, dir, rows) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [process.argv[1], '--mode', m, '--work-dir', dir, '--rows', String(rows)], { stdio: 'inherit' });
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${m} failed with exit ${code}`)));
  });
}

async function driver() {
  const sizes = getArg('--sizes', '100000,1000000').split(',').map(Number).filter((n) => n > 0);
  const results = [];
  for (const n of sizes) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-iso-bk-${n}-`));
    try {
      console.log(`[isolated-bench] === ${n} rows (NO --expose-gc) ===`);
      await execChild('seed', dir, n);
      await execChild('backup', dir, n);
      await execChild('restore', dir, n);
      const seedMeta = JSON.parse(fs.readFileSync(path.join(dir, 'seed-meta.json'), 'utf8'));
      const bkMeta = JSON.parse(fs.readFileSync(path.join(dir, 'backup-meta.json'), 'utf8'));
      const rsMeta = JSON.parse(fs.readFileSync(path.join(dir, 'restore-meta.json'), 'utf8'));
      const entry = {
        rows: n,
        dbSizeBytes: seedMeta.dbSizeBytes,
        archiveSizeBytes: bkMeta.archiveSizeBytes,
        compressionRatio: Number((bkMeta.archiveSizeBytes / seedMeta.dbSizeBytes).toFixed(3)),
        backup: bkMeta,
        restore: rsMeta,
      };
      results.push(entry);
      console.log(`[isolated-bench] ✓ ${n}: backup=${bkMeta.backupMs}ms peakRSS=${bkMeta.peakRssMiB}MiB peakHeap=${bkMeta.peakHeapMiB}MiB | restore=${rsMeta.restoreMs}ms peakRSS=${rsMeta.peakRssMiB}MiB peakHeap=${rsMeta.peakHeapMiB}MiB | sha256=MATCH`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), nodeVersion: process.version, engine: 'sqlite', forcedGc: false, isolatedProcesses: true, results }, null, 2) + '\n');
  console.log(`Saved ${outFile}`);
}

if (mode === 'seed') await runSeed();
else if (mode === 'backup') await runBackup();
else if (mode === 'restore') await runRestore();
else await driver();
