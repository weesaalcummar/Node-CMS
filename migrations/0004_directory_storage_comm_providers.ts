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
 * Migration 0004:
 * 1. Adds Account Directory, Avatar Photo, TOTP MFA, OIDC Subject Linking, and Security Prefs columns to administrators.
 * 2. Adds oidc_id_token column to sessions for Central OIDC global single sign-out.
 * 3. Adds cloud bucket & etag metadata columns to storage_files for S3 / Cloudflare R2 providers.
 */
export const directoryStorageCommMigration: MigrationDefinition = {
  id: '0004_directory_storage_comm_providers',
  description: 'Add account directory OIDC/MFA/avatar columns, session OIDC hint, and cloud storage bucket/etag metadata',
  checksum: computeMigrationChecksum('baskethunt-cms-0004-directory-storage-comm-v1.0.0'),
  reversible: false,
  async up(db) {
    const t = (name: string) => db.table(name);

    const adminCols: Array<{ col: string; mariaDef: string; sqliteDef: string }> = [
      { col: 'avatar_ref', mariaDef: 'VARCHAR(255) NULL', sqliteDef: 'TEXT NULL' },
      { col: 'job_title', mariaDef: 'VARCHAR(120) NULL', sqliteDef: 'TEXT NULL' },
      { col: 'phone', mariaDef: 'VARCHAR(48) NULL', sqliteDef: 'TEXT NULL' },
      { col: 'mfa_enabled', mariaDef: 'TINYINT(1) NOT NULL DEFAULT 0', sqliteDef: 'INTEGER NOT NULL DEFAULT 0' },
      { col: 'mfa_secret_id', mariaDef: 'VARCHAR(64) NULL', sqliteDef: 'TEXT NULL' },
      { col: 'mfa_recovery_hashes_json', mariaDef: 'LONGTEXT NULL', sqliteDef: 'TEXT NULL' },
      { col: 'oidc_provider', mariaDef: 'VARCHAR(80) NULL', sqliteDef: 'TEXT NULL' },
      { col: 'oidc_subject', mariaDef: 'VARCHAR(190) NULL', sqliteDef: 'TEXT NULL' },
      { col: 'security_prefs_json', mariaDef: 'LONGTEXT NULL', sqliteDef: 'TEXT NULL' },
    ];

    for (const def of adminCols) {
      if (!(await tableHasColumn(db, 'administrators', def.col))) {
        await db.executeDdl(
          db.driver === 'mariadb'
            ? `ALTER TABLE \`${t('administrators')}\` ADD COLUMN \`${def.col}\` ${def.mariaDef}`
            : `ALTER TABLE "${t('administrators')}" ADD COLUMN "${def.col}" ${def.sqliteDef}`
        );
      }
    }

    if (!(await tableHasColumn(db, 'sessions', 'oidc_id_token'))) {
      await db.executeDdl(
        db.driver === 'mariadb'
          ? `ALTER TABLE \`${t('sessions')}\` ADD COLUMN \`oidc_id_token\` LONGTEXT NULL`
          : `ALTER TABLE "${t('sessions')}" ADD COLUMN "oidc_id_token" TEXT NULL`
      );
    }

    const storageCols: Array<{ col: string; mariaDef: string; sqliteDef: string }> = [
      { col: 'bucket', mariaDef: 'VARCHAR(120) NULL', sqliteDef: 'TEXT NULL' },
      { col: 'etag', mariaDef: 'VARCHAR(120) NULL', sqliteDef: 'TEXT NULL' },
    ];

    for (const def of storageCols) {
      if (!(await tableHasColumn(db, 'storage_files', def.col))) {
        await db.executeDdl(
          db.driver === 'mariadb'
            ? `ALTER TABLE \`${t('storage_files')}\` ADD COLUMN \`${def.col}\` ${def.mariaDef}`
            : `ALTER TABLE "${t('storage_files')}" ADD COLUMN "${def.col}" ${def.sqliteDef}`
        );
      }
    }
  },
};
