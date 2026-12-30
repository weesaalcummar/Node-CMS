import type { MigrationDefinition } from '../src/database/migrations.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

interface IndexSpec {
  table: string;
  name: string;
  columns: string[];
}

// Track exact ownership of indexes created by migration 0010 in `settings`
// so down() NEVER drops an index that already existed before 0010 on MariaDB, MySQL, OR SQLite.
const OWNERSHIP_KEY = 'migration_0010_created_indexes';

// Justified hot-path & MariaDB/SQLite parity indexes identified in docs/audit/v1.1.9/DATABASE-QUERY-AUDIT.md
const PHASE2B_INDEXES: IndexSpec[] = [
  // Hot composite indexes (DB-04)
  { table: 'background_jobs', name: 'idx_jobs_poll_due', columns: ['status', 'scheduled_for', 'priority', 'id'] },
  { table: 'background_jobs', name: 'idx_jobs_idem_key', columns: ['idempotency_key'] },
  { table: 'login_attempts', name: 'idx_login_attempts_email_time', columns: ['email', 'attempted_at'] },
  { table: 'login_attempts', name: 'idx_login_attempts_ip_time', columns: ['ip_address', 'attempted_at'] },
  { table: 'comm_messages', name: 'idx_comm_msg_tenant_status', columns: ['tenant_id', 'status'] },
  { table: 'webhook_deliveries', name: 'idx_whd_tenant_id', columns: ['tenant_id', 'id'] },
  { table: 'audit_logs', name: 'idx_audit_event_id', columns: ['event_type', 'id'] },
  { table: 'cache_entries', name: 'idx_cache_expires', columns: ['expires_at'] },
  { table: 'analytics_events', name: 'idx_analytics_tenant_created', columns: ['tenant_id', 'created_at'] },
  // Parity indexes for SQLite (may already exist on MariaDB/MySQL from 0001/0002)
  { table: 'audit_logs', name: 'idx_audit_created', columns: ['created_at'] },
  { table: 'sessions', name: 'idx_sessions_expires', columns: ['expires_at'] },
  { table: 'tenants', name: 'idx_tenants_status', columns: ['status'] },
  { table: 'storage_files', name: 'idx_files_tenant', columns: ['tenant_id'] },
  { table: 'storage_files', name: 'idx_files_app', columns: ['app_id'] },
  { table: 'search_index_entries', name: 'idx_search_tenant', columns: ['tenant_id'] },
  { table: 'media_assets', name: 'idx_media_tenant', columns: ['tenant_id'] },
  { table: 'settings', name: 'idx_settings_group', columns: ['setting_group'] },
  { table: 'administrators', name: 'idx_admins_status', columns: ['status'] },
  { table: 'ip_policies', name: 'idx_ip_tenant', columns: ['tenant_id'] },
];

export const phase2bIndexesAndPerfMigration: MigrationDefinition = {
  id: '0010_phase2b_indexes_and_perf',
  description: 'Add justified composite & SQLite parity indexes with exact per-engine creation ownership tracking',
  checksum: computeMigrationChecksum('baskethunt-cms-0010-phase2b-indexes-v1.1.9'),
  reversible: true,
  async up(db) {
    const createdBy0010: Array<{ table: string; name: string }> = [];
    for (const idx of PHASE2B_INDEXES) {
      if (!(await db.tableExists(idx.table))) continue;
      if (await db.indexExists(idx.table, idx.name)) continue;
      const tbl = db.table(idx.table);
      if (db.driver === 'mariadb') {
        const cols = idx.columns.map((c) => `\`${c}\``).join(', ');
        await db.executeDdl(`CREATE INDEX \`${idx.name}\` ON \`${tbl}\` (${cols})`);
      } else {
        const cols = idx.columns.map((c) => `"${c}"`).join(', ');
        await db.executeDdl(`CREATE INDEX IF NOT EXISTS "${idx.name}" ON "${tbl}" (${cols})`);
      }
      createdBy0010.push({ table: idx.table, name: idx.name });
    }

    if (await db.tableExists('settings')) {
      const st = db.table('settings');
      const now = new Date().toISOString();
      const payload = JSON.stringify(createdBy0010);
      const existing = await db.query<{ setting_key: string }>(
        `SELECT setting_key FROM ${st} WHERE setting_key = ? LIMIT 1`,
        [OWNERSHIP_KEY]
      );
      if (existing.rows.length > 0) {
        await db.query(
          `UPDATE ${st} SET setting_value = ?, setting_group = 'migrations', updated_at = ? WHERE setting_key = ?`,
          [payload, now, OWNERSHIP_KEY]
        );
      } else {
        await db.query(
          `INSERT INTO ${st} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, 'migrations', ?)`,
          [OWNERSHIP_KEY, payload, now]
        );
      }
    }
  },
  async down(db) {
    let owned: Array<{ table: string; name: string }> = [];
    if (await db.tableExists('settings')) {
      const st = db.table('settings');
      const res = await db.query<{ setting_value: string }>(
        `SELECT setting_value FROM ${st} WHERE setting_key = ? LIMIT 1`,
        [OWNERSHIP_KEY]
      );
      if (res.rows[0]?.setting_value) {
        try {
          const parsed = JSON.parse(res.rows[0].setting_value) as unknown;
          if (Array.isArray(parsed)) {
            owned = parsed.filter(
              (x): x is { table: string; name: string } =>
                Boolean(x) && typeof (x as { table?: unknown }).table === 'string' && typeof (x as { name?: unknown }).name === 'string'
            );
          }
        } catch {
          owned = [];
        }
      }
    }

    for (const idx of owned) {
      if (!(await db.tableExists(idx.table))) continue;
      if (!(await db.indexExists(idx.table, idx.name))) continue;
      const tbl = db.table(idx.table);
      if (db.driver === 'mariadb') {
        await db.executeDdl(`DROP INDEX \`${idx.name}\` ON \`${tbl}\``);
      } else {
        await db.executeDdl(`DROP INDEX IF EXISTS "${idx.name}"`);
      }
    }

    if (await db.tableExists('settings')) {
      await db.query(`DELETE FROM ${db.table('settings')} WHERE setting_key = ?`, [OWNERSHIP_KEY]);
    }
  },
};
