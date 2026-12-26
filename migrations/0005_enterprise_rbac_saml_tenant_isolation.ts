import type { MigrationDefinition } from '../src/database/migrations.js';
import type { DatabaseAdapter } from '../src/database/types.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

async function tableHasColumn(db: DatabaseAdapter, tableName: string, colName: string): Promise<boolean> {
  const fullTable = db.table(tableName);
  if (db.driver === 'mariadb') {
    const res = await db.query<{ Field: string }>(`SHOW COLUMNS FROM \`${fullTable}\` LIKE ?`, [colName]);
    return res.rows.length > 0;
  }
  const res = await db.query<{ name: string }>(`PRAGMA table_info("${fullTable}")`);
  return res.rows.some((r) => r.name === colName);
}

/**
 * Migration 0005:
 * 1. Adds active_tenant_id to sessions so multi-tenant switching persists reliably in DB + cookie.
 * 2. Adds directory_apps_json to administrators so App Switcher renders only connected Accounts Directory apps.
 * 3. Adds permissions_json to roles to support granular custom RBAC role assignment persistence.
 */
export const enterpriseRbacSamlIsolationMigration: MigrationDefinition = {
  id: '0005_enterprise_rbac_saml_tenant_isolation',
  description: 'Add session active_tenant_id, administrator directory_apps_json, and role permissions_json',
  checksum: computeMigrationChecksum('baskethunt-cms-0005-rbac-saml-isolation-v1.0.0'),
  reversible: false,
  async up(db) {
    const t = (name: string) => db.table(name);

    if (!(await tableHasColumn(db, 'sessions', 'active_tenant_id'))) {
      if (db.driver === 'mariadb') {
        await db.executeDdl(
          `ALTER TABLE \`${t('sessions')}\` ADD COLUMN active_tenant_id VARCHAR(64) NULL AFTER oidc_id_token`
        );
      } else {
        await db.executeDdl(`ALTER TABLE "${t('sessions')}" ADD COLUMN active_tenant_id TEXT NULL`);
      }
    }

    if (!(await tableHasColumn(db, 'administrators', 'directory_apps_json'))) {
      if (db.driver === 'mariadb') {
        await db.executeDdl(
          `ALTER TABLE \`${t('administrators')}\` ADD COLUMN directory_apps_json TEXT NULL AFTER oidc_subject`
        );
      } else {
        await db.executeDdl(`ALTER TABLE "${t('administrators')}" ADD COLUMN directory_apps_json TEXT NULL`);
      }
    }

    if (!(await tableHasColumn(db, 'roles', 'permissions_json'))) {
      if (db.driver === 'mariadb') {
        await db.executeDdl(
          `ALTER TABLE \`${t('roles')}\` ADD COLUMN permissions_json TEXT NULL AFTER description`
        );
      } else {
        await db.executeDdl(`ALTER TABLE "${t('roles')}" ADD COLUMN permissions_json TEXT NULL`);
      }
    }
  },
};
