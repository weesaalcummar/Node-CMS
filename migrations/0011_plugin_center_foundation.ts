import type { MigrationDefinition } from '../src/database/migrations.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

export const pluginCenterFoundationMigration: MigrationDefinition = {
  id: '0011_plugin_center_foundation',
  description: 'Add Enterprise Plugin Center foundation tables: trusted_plugin_publishers, tenant_plugins, and plugin_install_history',
  checksum: computeMigrationChecksum('baskethunt-cms-0011-plugin-center-foundation-v1.1.9'),
  reversible: true,
  async up(db) {
    const isMaria = db.driver === 'mariadb';
    const ddl = async (mariaSql: string, sqliteSql: string) => {
      await db.executeDdl(isMaria ? mariaSql : sqliteSql);
    };

    // Separate Ed25519 trust store for plugin publishers (isolated from CMS core release trust keys)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${db.table('trusted_plugin_publishers')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        publisher_id VARCHAR(64) NOT NULL,
        display_name VARCHAR(120) NOT NULL,
        key_id VARCHAR(64) NOT NULL UNIQUE,
        public_key_pem TEXT NOT NULL,
        fingerprint VARCHAR(96) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        created_by VARCHAR(190) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        revoked_at VARCHAR(40) NULL,
        revoked_reason VARCHAR(255) NULL,
        INDEX idx_tpp_publisher_status (publisher_id, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${db.table('trusted_plugin_publishers')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        publisher_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        key_id TEXT NOT NULL UNIQUE,
        public_key_pem TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        revoked_reason TEXT
      )`
    );

    // Per-tenant plugin assignment and enablement
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${db.table('tenant_plugins')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        plugin_id VARCHAR(80) NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        config_json TEXT NULL,
        assigned_by VARCHAR(190) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_tenant_plugin (tenant_id, plugin_id),
        INDEX idx_tp_plugin (plugin_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${db.table('tenant_plugins')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT,
        assigned_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (tenant_id, plugin_id)
      )`
    );

    // Immutable plugin installation, upgrade, rollback, and lifecycle history
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${db.table('plugin_install_history')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        plugin_id VARCHAR(80) NOT NULL,
        action VARCHAR(32) NOT NULL,
        from_version VARCHAR(32) NULL,
        to_version VARCHAR(32) NULL,
        publisher_id VARCHAR(64) NULL,
        key_id VARCHAR(64) NULL,
        status VARCHAR(24) NOT NULL,
        summary VARCHAR(500) NOT NULL,
        actor_email VARCHAR(190) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_pih_plugin_created (plugin_id, created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${db.table('plugin_install_history')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plugin_id TEXT NOT NULL,
        action TEXT NOT NULL,
        from_version TEXT,
        to_version TEXT,
        publisher_id TEXT,
        key_id TEXT,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`
    );
  },
  async down(db) {
    const isMaria = db.driver === 'mariadb';
    for (const tbl of ['plugin_install_history', 'tenant_plugins', 'trusted_plugin_publishers']) {
      if (!(await db.tableExists(tbl))) continue;
      const full = db.table(tbl);
      await db.executeDdl(isMaria ? `DROP TABLE IF EXISTS \`${full}\`` : `DROP TABLE IF EXISTS "${full}"`);
    }
  },
};
