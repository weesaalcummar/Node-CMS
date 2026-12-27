import type { MigrationDefinition } from '../src/database/migrations.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

/**
 * Migration 0009:
 * 1. Enforces database-level tenant-scoped idempotency on `comm_messages (tenant_id, idempotency_key)`.
 * 2. Adds persistent versioned `provider_config_id` column on `storage_files` so historical
 *    cloud objects resolve against their exact creation-time bucket/account configuration.
 */
export const commOutboxIdempotencyAndStorageConfigsMigration: MigrationDefinition = {
  id: '0009_comm_outbox_idempotency_and_storage_configs',
  description: 'Add tenant-scoped unique idempotency index on comm_messages and provider_config_id on storage_files',
  checksum: computeMigrationChecksum('baskethunt-cms-0009-comm-idempotency-storage-configs-v1.1.5'),
  reversible: false,
  async up(db) {
    const t = (name: string) => db.table(name);

    if (!(await db.indexExists('comm_messages', 'uq_comm_tenant_idem'))) {
      if (db.driver === 'mariadb') {
        await db.executeDdl(
          `CREATE UNIQUE INDEX \`uq_comm_tenant_idem\` ON \`${t('comm_messages')}\` (\`tenant_id\`, \`idempotency_key\`)`
        );
      } else {
        await db.executeDdl(
          `CREATE UNIQUE INDEX IF NOT EXISTS "uq_comm_tenant_idem" ON "${t('comm_messages')}" ("tenant_id", "idempotency_key")`
        );
      }
    }

    if (!(await db.columnExists('storage_files', 'provider_config_id'))) {
      await db.executeDdl(
        db.driver === 'mariadb'
          ? `ALTER TABLE \`${t('storage_files')}\` ADD COLUMN \`provider_config_id\` VARCHAR(64) NULL`
          : `ALTER TABLE "${t('storage_files')}" ADD COLUMN "provider_config_id" TEXT NULL`
      );
    }
  },
};
