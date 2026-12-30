import type { MigrationDefinition } from '../src/database/migrations.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

interface IndexSpec {
  table: string;
  name: string;
  columns: string[];
  ownedBy0010: boolean;
}

// Justified hot-path & MariaDB/SQLite parity indexes identified in docs/audit/v1.1.9/DATABASE-QUERY-AUDIT.md
const PHASE2B_INDEXES: IndexSpec[] = [
  // Newly introduced indexes owned by 0010 (safe to drop in down() on all engines)
  { table: 'background_jobs', name: 'idx_jobs_poll_due', columns: ['status', 'scheduled_for', 'priority', 'id'], ownedBy0010: true },
  { table: 'background_jobs', name: 'idx_jobs_idem_key', columns: ['idempotency_key'], ownedBy0010: true },
  { table: 'login_attempts', name: 'idx_login_attempts_email_time', columns: ['email', 'attempted_at'], ownedBy0010: true },
  { table: 'login_attempts', name: 'idx_login_attempts_ip_time', columns: ['ip_address', 'attempted_at'], ownedBy0010: true },
  { table: 'comm_messages', name: 'idx_comm_msg_tenant_status', columns: ['tenant_id', 'status'], ownedBy0010: true },
  { table: 'webhook_deliveries', name: 'idx_whd_tenant_id', columns: ['tenant_id', 'id'], ownedBy0010: true },
  { table: 'audit_logs', name: 'idx_audit_event_id', columns: ['event_type', 'id'], ownedBy0010: true },
  { table: 'cache_entries', name: 'idx_cache_expires', columns: ['expires_at'], ownedBy0010: true },
  { table: 'analytics_events', name: 'idx_analytics_tenant_created', columns: ['tenant_id', 'created_at'], ownedBy0010: true },
  // SQLite parity indexes (already exist on MariaDB from 0001/0002 — never drop on MariaDB rollback)
  { table: 'audit_logs', name: 'idx_audit_created', columns: ['created_at'], ownedBy0010: false },
  { table: 'sessions', name: 'idx_sessions_expires', columns: ['expires_at'], ownedBy0010: false },
  { table: 'tenants', name: 'idx_tenants_status', columns: ['status'], ownedBy0010: false },
  { table: 'storage_files', name: 'idx_files_tenant', columns: ['tenant_id'], ownedBy0010: false },
  { table: 'storage_files', name: 'idx_files_app', columns: ['app_id'], ownedBy0010: false },
  { table: 'search_index_entries', name: 'idx_search_tenant', columns: ['tenant_id'], ownedBy0010: false },
  { table: 'media_assets', name: 'idx_media_tenant', columns: ['tenant_id'], ownedBy0010: false },
  { table: 'settings', name: 'idx_settings_group', columns: ['setting_group'], ownedBy0010: false },
  { table: 'administrators', name: 'idx_admins_status', columns: ['status'], ownedBy0010: false },
  { table: 'ip_policies', name: 'idx_ip_tenant', columns: ['tenant_id'], ownedBy0010: false },
];

export const phase2bIndexesAndPerfMigration: MigrationDefinition = {
  id: '0010_phase2b_indexes_and_perf',
  description: 'Add justified composite & SQLite parity indexes for jobs, rate limiting, outbox, audit logs, pruning, and multi-tenant lookups',
  checksum: computeMigrationChecksum('baskethunt-cms-0010-phase2b-indexes-v1.1.9'),
  reversible: true,
  async up(db) {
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
    }
  },
  async down(db) {
    for (const idx of PHASE2B_INDEXES) {
      if (db.driver === 'mariadb' && !idx.ownedBy0010) continue;
      if (!(await db.tableExists(idx.table))) continue;
      if (!(await db.indexExists(idx.table, idx.name))) continue;
      const tbl = db.table(idx.table);
      if (db.driver === 'mariadb') {
        await db.executeDdl(`DROP INDEX \`${idx.name}\` ON \`${tbl}\``);
      } else {
        await db.executeDdl(`DROP INDEX IF EXISTS "${idx.name}"`);
      }
    }
  },
};
