import { computeMigrationChecksum } from '../src/database/migrations.js';
/**
 * Migration 0003:
 * 1. Adds tenant_id column & index to audit_logs for strict tenant-scoped audit history.
 * 2. Adds header_logo_ref, collapse_logo_ref, and favicon_ref columns to tenant_branding
 *    for dynamic per-tenant / per-installation custom branding logos & site favicons.
 */
export const tenantIsolationAndBrandingMigration = {
    id: '0003_tenant_isolation_and_branding',
    description: 'Add tenant_id to audit_logs and custom header logo, collapse icon, and favicon slots to tenant_branding',
    checksum: computeMigrationChecksum('baskethunt-cms-0003-isolation-branding-v1.0.0'),
    reversible: false,
    async up(db) {
        const t = (name) => db.table(name);
        // 1. Tenant-scoped audit logs (independently idempotent column & index guards)
        if (!(await db.columnExists('audit_logs', 'tenant_id'))) {
            if (db.driver === 'mariadb') {
                await db.executeDdl(`ALTER TABLE \`${t('audit_logs')}\` ADD COLUMN \`tenant_id\` VARCHAR(64) NULL AFTER \`event_type\``);
            }
            else {
                await db.executeDdl(`ALTER TABLE "${t('audit_logs')}" ADD COLUMN "tenant_id" TEXT NULL`);
            }
        }
        if (!(await db.indexExists('audit_logs', 'idx_audit_tenant'))) {
            if (db.driver === 'mariadb') {
                await db.executeDdl(`ALTER TABLE \`${t('audit_logs')}\` ADD INDEX \`idx_audit_tenant\` (\`tenant_id\`)`);
            }
            else {
                await db.executeDdl(`CREATE INDEX IF NOT EXISTS "idx_audit_tenant" ON "${t('audit_logs')}"("tenant_id")`);
            }
        }
        // 2. Branding asset slots (header logo, collapsed sidebar mini icon, site favicon)
        const brandingCols = [
            { col: 'header_logo_ref', mariadbType: 'VARCHAR(255) NULL' },
            { col: 'collapse_logo_ref', mariadbType: 'VARCHAR(255) NULL' },
            { col: 'favicon_ref', mariadbType: 'VARCHAR(255) NULL' },
        ];
        for (const def of brandingCols) {
            if (!(await db.columnExists('tenant_branding', def.col))) {
                if (db.driver === 'mariadb') {
                    await db.executeDdl(`ALTER TABLE \`${t('tenant_branding')}\` ADD COLUMN \`${def.col}\` ${def.mariadbType}`);
                }
                else {
                    await db.executeDdl(`ALTER TABLE "${t('tenant_branding')}" ADD COLUMN "${def.col}" TEXT NULL`);
                }
            }
        }
    },
};
