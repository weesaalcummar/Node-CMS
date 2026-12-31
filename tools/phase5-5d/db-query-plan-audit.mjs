#!/usr/bin/env node
/**
 * Phase 5.5D — Database Query Plan Audit
 *
 * Inspects EXPLAIN QUERY PLAN (SQLite) or EXPLAIN (MariaDB/MySQL) on synthetic
 * datasets for hot-path CMS queries to confirm index usage and detect full-table scans.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MigrationEngine } from '../../dist/src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../../dist/src/database/all-migrations.js';
import { seedEnterpriseBaseline } from '../../dist/src/enterprise/bootstrap.js';

const args = process.argv.slice(2);
const engine = args.includes('--engine') ? args[args.indexOf('--engine') + 1] : process.env.DB_ENGINE || 'sqlite';
const outFile = path.resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : `docs/evidence/v1.1.9/phase-5-5d/db-query-plans-${engine}.json`);

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-qplan-${engine}-`));
  let db;
  try {
    if (engine === 'sqlite') {
      const { SqliteAdapter } = await import('../../dist/src/database/sqlite-adapter.js');
      const dbPath = path.join(workDir, 'qplan.sqlite');
      db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
    } else {
      const { MariaDbAdapter } = await import('../../dist/src/database/mariadb-adapter.js');
      const urlStr = engine === 'mysql' ? process.env.TEST_MYSQL_URL : process.env.TEST_MARIADB_URL;
      if (!urlStr) throw new Error(`Missing URL env var for ${engine}`);
      const u = new URL(urlStr);
      db = new MariaDbAdapter({
        driver: 'mariadb',
        host: u.hostname,
        port: Number(u.port || 3306),
        database: u.pathname.replace(/^\//, ''),
        user: decodeURIComponent(u.username),
        password: decodeURIComponent(u.password),
        prefix: `bhqp${crypto.randomBytes(2).toString('hex')}_`,
      });
    }

    const mig = new MigrationEngine(db, path.join(workDir, 'locks'));
    await mig.runUp(ALL_CMS_MIGRATIONS);
    await seedEnterpriseBaseline(db, 'Query Plan CMS');

    // Seed synthetic rows for realistic planner stats
    const now = new Date().toISOString();
    for (let i = 0; i < 200; i++) {
      await db.query(
        `INSERT INTO ${db.table('login_attempts')} (email, ip_address, succeeded, attempted_at) VALUES (?, ?, 0, ?)`,
        [`user${i}@example.test`, `203.0.113.${i % 250}`, now]
      );
      await db.query(
        `INSERT INTO ${db.table('audit_logs')} (event_type, actor_email, ip_address, summary, created_at) VALUES (?, ?, ?, ?, ?)`,
        [i % 2 === 0 ? 'auth.login' : 'plugin.action', `user${i}@example.test`, `203.0.113.${i % 250}`, `Synthetic event ${i}`, now]
      );
    }

    const explainPrefix = engine === 'sqlite' ? 'EXPLAIN QUERY PLAN ' : 'EXPLAIN ';
    const queries = [
      {
        id: 'session_lookup',
        sql: `SELECT s.id, s.admin_id, a.email FROM ${db.table('sessions')} s JOIN ${db.table('administrators')} a ON a.id = s.admin_id WHERE s.id = ? LIMIT 1`,
        params: ['0'.repeat(64)],
      },
      {
        id: 'login_rate_limit_email',
        sql: `SELECT COUNT(*) AS cnt FROM ${db.table('login_attempts')} WHERE email = ? AND succeeded = 0 AND attempted_at >= ?`,
        params: ['user1@example.test', '2020-01-01T00:00:00.000Z'],
      },
      {
        id: 'login_rate_limit_ip',
        sql: `SELECT COUNT(*) AS cnt FROM ${db.table('login_attempts')} WHERE ip_address = ? AND succeeded = 0 AND attempted_at >= ?`,
        params: ['203.0.113.10', '2020-01-01T00:00:00.000Z'],
      },
      {
        id: 'audit_recent_by_event',
        sql: `SELECT id, event_type, created_at FROM ${db.table('audit_logs')} WHERE event_type = ? ORDER BY id DESC LIMIT 50`,
        params: ['auth.login'],
      },
      {
        id: 'background_jobs_poll',
        sql: `SELECT id, queue_name, status FROM ${db.table('background_jobs')} WHERE status = 'pending' AND scheduled_for <= ? ORDER BY priority DESC, id ASC LIMIT 5`,
        params: [now],
      },
      {
        id: 'cache_expiration_sweep',
        sql: `SELECT cache_key FROM ${db.table('cache_entries')} WHERE expires_at <= ? LIMIT 100`,
        params: [now],
      },
    ];

    const plans = [];
    for (const q of queries) {
      try {
        const res = await db.query(explainPrefix + q.sql, q.params);
        plans.push({ id: q.id, ok: true, plan: res.rows });
      } catch (err) {
        plans.push({ id: q.id, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(
      outFile,
      JSON.stringify({ generatedAt: new Date().toISOString(), engine, nodeVersion: process.version, plans }, null, 2) + '\n',
      'utf8'
    );
    console.log(`[db-query-plan-audit] engine=${engine} checked=${plans.length} queries -> ${outFile}`);
    for (const p of plans) {
      console.log(`  - ${p.id}: ${p.ok ? 'OK' : 'ERR'} ${JSON.stringify(p.plan || p.error)}`);
    }
  } finally {
    if (db) await db.close().catch(() => {});
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
