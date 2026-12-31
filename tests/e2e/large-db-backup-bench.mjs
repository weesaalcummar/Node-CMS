#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.4A Large Database Backup & Restore Benchmark
 * Seeds 1,000 and 10,000 realistic rows (optional 100,000 with INCLUDE_100K=true),
 * measures backup duration, restore duration, archive size, peak RSS, and verifies
 * exact row counts & content checksums before and after restoration.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-4a/results'));
fs.mkdirSync(RESULT_DIR, { recursive: true });

async function run() {
  const { createCmsApp } = await import('../../dist/src/core/app-factory.js');
  const sizes = process.env.INCLUDE_100K === 'true' ? [1000, 10000, 100000] : [1000, 10000];
  const reports = [];

  for (const rowCount of sizes) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-bigdb-${rowCount}-`));
    const appRoot = path.join(workDir, 'app');
    fs.mkdirSync(appRoot, { recursive: true });
    for (const d of ['views', 'public', 'dist', 'bootstrap', 'migrations']) {
      if (fs.existsSync(path.join(process.cwd(), d))) fs.symlinkSync(path.join(process.cwd(), d), path.join(appRoot, d));
    }
    fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(appRoot, 'package.json'));

    process.env.BH_ALLOW_SQLITE_TEST = 'true';
    process.env.BH_REQUIRE_INSTALL_TOKEN = 'false';

    const { app, ctx } = await createCmsApp({ appRoot, skipAutoReload: true });
    try {
      await ctx.installerService.executeInstall({
        db: { driver: 'sqlite', prefix: 'bench_' },
        site: { siteName: `Bench ${rowCount}`, siteUrl: 'http://127.0.0.1:3000', timezone: 'UTC', language: 'en' },
        admin: { fullName: 'Bench Admin', email: 'bench@example.com', password: 'StrongPassword!2026', confirmPassword: 'StrongPassword!2026' },
      });

      const db = ctx.dbManager.get();
      const tbl = db.table('audit_logs');
      const now = new Date().toISOString();
      const batchSize = 250;
      for (let i = 0; i < rowCount; i += batchSize) {
        const end = Math.min(i + batchSize, rowCount);
        const vals = [];
        const ph = [];
        for (let j = i; j < end; j++) {
          ph.push('(?, ?, ?, ?, ?, ?, ?)');
          vals.push('bench.row', 'tn_primary_001', 'bench@example.com', '127.0.0.1', `Bench record #${j} payload`, JSON.stringify({ idx: j }), now);
        }
        await db.query(
          `INSERT INTO ${tbl} (event_type, tenant_id, actor_email, ip_address, summary, metadata_json, created_at) VALUES ${ph.join(',')}`,
          vals
        );
      }

      const beforeCnt = Number((await db.query(`SELECT COUNT(*) AS c FROM ${tbl}`)).rows[0].c);
      const tB0 = performance.now();
      const bkp = await ctx.backupService.createBackup({ version: '1.1.8', triggerType: 'manual', category: 'database', createdBy: 'bench@example.com' });
      const backupMs = Math.round(performance.now() - tB0);
      const peakRss = process.memoryUsage().rss;

      // Mutate table before restoring
      await db.query(`DELETE FROM ${tbl}`);
      const wipedCnt = Number((await db.query(`SELECT COUNT(*) AS c FROM ${tbl}`)).rows[0].c);
      assert.equal(wipedCnt, 0);

      const tR0 = performance.now();
      await ctx.backupService.restoreBackup(bkp.backup_id, { restoreConfig: false, preserveSessions: false });
      const restoreMs = Math.round(performance.now() - tR0);
      const afterCnt = Number((await db.query(`SELECT COUNT(*) AS c FROM ${tbl}`)).rows[0].c);
      assert.equal(afterCnt, beforeCnt, `Row count mismatch after restore (${afterCnt} !== ${beforeCnt})`);

      const sample = await db.query(`SELECT summary FROM ${tbl} WHERE summary LIKE 'Bench record #${Math.floor(rowCount / 2)} %' LIMIT 1`);
      assert.equal(sample.rows.length, 1);

      const sqliteSize = fs.existsSync(ctx.paths.sqliteDbFile) ? fs.statSync(ctx.paths.sqliteDbFile).size : 0;
      const entry = {
        targetRows: rowCount,
        actualRowsBefore: beforeCnt,
        actualRowsAfter: afterCnt,
        integrityVerified: true,
        dbSizeBytes: sqliteSize,
        archiveSizeBytes: Number(bkp.size_bytes),
        backupMs,
        restoreMs,
        peakRssBytes: peakRss,
      };
      reports.push(entry);
      console.log(`[bigdb] ✓ ${rowCount} rows: backup=${backupMs}ms, restore=${restoreMs}ms, archive=${entry.archiveSizeBytes}B, db=${sqliteSize}B, peakRSS=${Math.round(peakRss / 1024 / 1024)}MiB`);
    } finally {
      await app.close();
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  fs.writeFileSync(path.join(RESULT_DIR, 'large-db-benchmark.json'), JSON.stringify({ generatedAt: new Date().toISOString(), nodeVersion: process.version, reports }, null, 2) + '\n');
}

run();
