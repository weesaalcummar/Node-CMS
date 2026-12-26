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
 * Migration 0006:
 * Adds Central Media Management metadata to `storage_files` (WordPress-style
 * title, alt text, caption, source context, updated_at) and links
 * `tenant_branding` slots & `administrators.avatar_file_id` directly to
 * canonical `storage_files.file_id` entries routed through Cloud / Local storage.
 */
export const centralMediaManagementMigration: MigrationDefinition = {
  id: '0006_central_media_management',
  description: 'Add WordPress-style media metadata to storage_files and media file_id links on branding/avatars',
  checksum: computeMigrationChecksum('baskethunt-cms-0006-central-media-v1.0.0'),
  reversible: false,
  async up(db) {
    const t = (name: string) => db.table(name);

    const fileCols: Array<{ col: string; mariadbType: string; sqliteType: string }> = [
      { col: 'title', mariadbType: 'VARCHAR(255) NULL', sqliteType: 'TEXT NULL' },
      { col: 'alt_text', mariadbType: 'VARCHAR(255) NULL', sqliteType: 'TEXT NULL' },
      { col: 'caption', mariadbType: 'TEXT NULL', sqliteType: 'TEXT NULL' },
      { col: 'source_context', mariadbType: "VARCHAR(48) NOT NULL DEFAULT 'library'", sqliteType: "TEXT NOT NULL DEFAULT 'library'" },
      { col: 'updated_at', mariadbType: 'VARCHAR(40) NULL', sqliteType: 'TEXT NULL' },
    ];

    for (const def of fileCols) {
      if (!(await tableHasColumn(db, 'storage_files', def.col))) {
        if (db.driver === 'mariadb') {
          await db.executeDdl(`ALTER TABLE \`${t('storage_files')}\` ADD COLUMN \`${def.col}\` ${def.mariadbType}`);
        } else {
          await db.executeDdl(`ALTER TABLE "${t('storage_files')}" ADD COLUMN "${def.col}" ${def.sqliteType}`);
        }
      }
    }

    const brandingFileCols = ['header_logo_file_id', 'collapse_logo_file_id', 'favicon_file_id'];
    for (const col of brandingFileCols) {
      if (!(await tableHasColumn(db, 'tenant_branding', col))) {
        if (db.driver === 'mariadb') {
          await db.executeDdl(`ALTER TABLE \`${t('tenant_branding')}\` ADD COLUMN \`${col}\` VARCHAR(64) NULL`);
        } else {
          await db.executeDdl(`ALTER TABLE "${t('tenant_branding')}" ADD COLUMN "${col}" TEXT NULL`);
        }
      }
    }

    if (!(await tableHasColumn(db, 'administrators', 'avatar_file_id'))) {
      if (db.driver === 'mariadb') {
        await db.executeDdl(`ALTER TABLE \`${t('administrators')}\` ADD COLUMN \`avatar_file_id\` VARCHAR(64) NULL`);
      } else {
        await db.executeDdl(`ALTER TABLE "${t('administrators')}" ADD COLUMN "avatar_file_id" TEXT NULL`);
      }
    }
  },
};
