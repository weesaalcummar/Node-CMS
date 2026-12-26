import type { MigrationDefinition } from '../src/database/migrations.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

/**
 * Migration 0008:
 * - Extends `tenants` with primary organization profile fields (country, timezone,
 *   logo_ref, contact_phone, website_url, description, address, default_language,
 *   default_currency, owner_admin_id).
 * - Creates `trusted_update_keys` table for dashboard/installer-managed Ed25519
 *   update verification key metadata and audit/verification tracking.
 */
export const updateTrustAndTenantProfileMigration: MigrationDefinition = {
  id: '0008_update_trust_and_tenant_profile',
  description: 'Add primary organization profile columns to tenants and create trusted_update_keys table',
  checksum: computeMigrationChecksum('baskethunt-cms-0008-update-trust-tenant-profile-v1.0.0'),
  reversible: false,
  async up(db) {
    const t = (name: string) => db.table(name);

    const tenantColumns: Array<{ name: string; mariadb: string; sqlite: string }> = [
      { name: 'country', mariadb: 'VARCHAR(80) NULL', sqlite: 'TEXT' },
      { name: 'timezone', mariadb: 'VARCHAR(80) NULL', sqlite: 'TEXT' },
      { name: 'logo_ref', mariadb: 'VARCHAR(255) NULL', sqlite: 'TEXT' },
      { name: 'contact_phone', mariadb: 'VARCHAR(40) NULL', sqlite: 'TEXT' },
      { name: 'website_url', mariadb: 'VARCHAR(255) NULL', sqlite: 'TEXT' },
      { name: 'description', mariadb: 'TEXT NULL', sqlite: 'TEXT' },
      { name: 'address', mariadb: 'TEXT NULL', sqlite: 'TEXT' },
      { name: 'default_language', mariadb: 'VARCHAR(16) NULL', sqlite: 'TEXT' },
      { name: 'default_currency', mariadb: 'VARCHAR(16) NULL', sqlite: 'TEXT' },
      { name: 'owner_admin_id', mariadb: 'INT NULL', sqlite: 'INTEGER' },
    ];

    for (const col of tenantColumns) {
      if (!(await db.columnExists('tenants', col.name))) {
        if (db.driver === 'mariadb') {
          await db.executeDdl(
            `ALTER TABLE \`${t('tenants')}\` ADD COLUMN \`${col.name}\` ${col.mariadb}`
          );
        } else {
          await db.executeDdl(
            `ALTER TABLE "${t('tenants')}" ADD COLUMN "${col.name}" ${col.sqlite}`
          );
        }
      }
    }

    if (db.driver === 'mariadb') {
      await db.executeDdl(
        `CREATE TABLE IF NOT EXISTS \`${t('trusted_update_keys')}\` (
          id INT AUTO_INCREMENT PRIMARY KEY,
          key_id VARCHAR(32) NOT NULL UNIQUE,
          name VARCHAR(120) NOT NULL,
          description TEXT NULL,
          algorithm VARCHAR(32) NOT NULL DEFAULT 'Ed25519',
          fingerprint_sha256 VARCHAR(128) NOT NULL UNIQUE,
          public_key_pem TEXT NOT NULL,
          source VARCHAR(32) NOT NULL DEFAULT 'dashboard',
          status VARCHAR(24) NOT NULL DEFAULT 'active',
          configured_by VARCHAR(190) NOT NULL,
          last_verified_at VARCHAR(40) NULL,
          revoked_at VARCHAR(40) NULL,
          revoked_by VARCHAR(190) NULL,
          revoked_reason VARCHAR(255) NULL,
          replaced_by_key_id VARCHAR(32) NULL,
          created_at VARCHAR(40) NOT NULL,
          updated_at VARCHAR(40) NOT NULL,
          INDEX idx_tuk_status (status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
      );
      if (!(await db.indexExists('trusted_update_keys', 'idx_tuk_status'))) {
        await db.executeDdl(
          `ALTER TABLE \`${t('trusted_update_keys')}\` ADD INDEX \`idx_tuk_status\` (\`status\`)`
        );
      }
    } else {
      await db.executeDdl(
        `CREATE TABLE IF NOT EXISTS "${t('trusted_update_keys')}" (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          description TEXT,
          algorithm TEXT NOT NULL DEFAULT 'Ed25519',
          fingerprint_sha256 TEXT NOT NULL UNIQUE,
          public_key_pem TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'dashboard',
          status TEXT NOT NULL DEFAULT 'active',
          configured_by TEXT NOT NULL,
          last_verified_at TEXT,
          revoked_at TEXT,
          revoked_by TEXT,
          revoked_reason TEXT,
          replaced_by_key_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`
      );
      await db.executeDdl(
        `CREATE INDEX IF NOT EXISTS "idx_tuk_status" ON "${t('trusted_update_keys')}" (status)`
      );
    }
  },
};
