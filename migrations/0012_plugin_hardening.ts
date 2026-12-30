import type { MigrationDefinition } from '../src/database/migrations.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

export const pluginHardeningMigration: MigrationDefinition = {
  id: '0012_plugin_hardening',
  description: 'Phase 4C plugin hardening tables: plugin_migrations, plugin_operations, and plugin_permissions',
  checksum: computeMigrationChecksum('baskethunt-cms-0012-plugin-hardening-v1.1.9'),
  reversible: true,
  async up(db) {
    const isMaria = db.driver === 'mariadb';
    const ddl = async (mariaSql: string, sqliteSql: string) => {
      await db.executeDdl(isMaria ? mariaSql : sqliteSql);
    };

    // Versioned plugin migration history with checksums and failure tracking
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${db.table('plugin_migrations')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        plugin_id VARCHAR(80) NOT NULL,
        migration_id VARCHAR(120) NOT NULL,
        version VARCHAR(32) NOT NULL,
        checksum VARCHAR(96) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'applied',
        error_message VARCHAR(500) NULL,
        applied_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_pm_plugin_mig (plugin_id, migration_id),
        INDEX idx_pm_plugin_status (plugin_id, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${db.table('plugin_migrations')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plugin_id TEXT NOT NULL,
        migration_id TEXT NOT NULL,
        version TEXT NOT NULL,
        checksum TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'applied',
        error_message TEXT,
        applied_at TEXT NOT NULL,
        UNIQUE (plugin_id, migration_id)
      )`
    );

    // Durable plugin lifecycle operation locks and audit tracking
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${db.table('plugin_operations')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        op_id VARCHAR(64) NOT NULL UNIQUE,
        plugin_id VARCHAR(80) NOT NULL,
        action VARCHAR(32) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'running',
        actor_email VARCHAR(190) NOT NULL,
        started_at VARCHAR(40) NOT NULL,
        finished_at VARCHAR(40) NULL,
        summary VARCHAR(500) NULL,
        INDEX idx_po_plugin_status (plugin_id, status),
        INDEX idx_po_started (started_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${db.table('plugin_operations')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL UNIQUE,
        plugin_id TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        actor_email TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        summary TEXT
      )`
    );

    // Granular per-tenant role-based plugin permissions
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${db.table('plugin_permissions')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        plugin_id VARCHAR(80) NOT NULL,
        role_name VARCHAR(64) NOT NULL,
        permission_code VARCHAR(96) NOT NULL,
        allowed TINYINT(1) NOT NULL DEFAULT 1,
        updated_by VARCHAR(190) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_pp_tenant_plugin_role_perm (tenant_id, plugin_id, role_name, permission_code),
        INDEX idx_pp_tenant_plugin (tenant_id, plugin_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${db.table('plugin_permissions')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        role_name TEXT NOT NULL,
        permission_code TEXT NOT NULL,
        allowed INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (tenant_id, plugin_id, role_name, permission_code)
      )`
    );
  },
  async down(db) {
    const isMaria = db.driver === 'mariadb';
    const drop = async (name: string) => {
      await db.executeDdl(isMaria ? `DROP TABLE IF EXISTS \`${db.table(name)}\`` : `DROP TABLE IF EXISTS "${db.table(name)}"`);
    };
    await drop('plugin_permissions');
    await drop('plugin_operations');
    await drop('plugin_migrations');
  },
};
