import { computeMigrationChecksum } from '../src/database/migrations.js';
/**
 * Migration 0014 (v2.2.0 — Modular Admin Dashboard & Settings):
 * Adds persistent tenant-scoped organization widget defaults and
 * per-user dashboard preferences. Compatible with MariaDB, MySQL & SQLite.
 */
export const dashboardWidgetPreferencesMigration = {
    id: '0014_dashboard_widget_preferences',
    description: 'Add dashboard_org_settings and dashboard_user_preferences tables for modular Admin Center dashboard',
    checksum: computeMigrationChecksum('baskethunt-cms-0014-dashboard-widget-preferences-v2.2.0'),
    reversible: true,
    async up(db) {
        const orgTbl = db.table('dashboard_org_settings');
        const userTbl = db.table('dashboard_user_preferences');
        if (db.driver === 'mariadb') {
            await db.executeDdl(`
        CREATE TABLE IF NOT EXISTS \`${orgTbl}\` (
          \`tenant_id\` VARCHAR(64) NOT NULL,
          \`widget_id\` VARCHAR(160) NOT NULL,
          \`enabled\` TINYINT(1) NOT NULL DEFAULT 1,
          \`display_order\` INT NOT NULL DEFAULT 100,
          \`size\` VARCHAR(16) NOT NULL DEFAULT 'small',
          \`refresh_interval\` INT NOT NULL DEFAULT 300,
          \`settings_json\` TEXT NULL,
          \`allowed_roles_json\` TEXT NULL,
          \`updated_by\` VARCHAR(191) NOT NULL DEFAULT 'system',
          \`updated_at\` VARCHAR(40) NOT NULL,
          PRIMARY KEY (\`tenant_id\`, \`widget_id\`),
          KEY \`idx_dash_org_tenant_order\` (\`tenant_id\`, \`display_order\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
            await db.executeDdl(`
        CREATE TABLE IF NOT EXISTS \`${userTbl}\` (
          \`tenant_id\` VARCHAR(64) NOT NULL,
          \`admin_id\` BIGINT NOT NULL,
          \`widget_id\` VARCHAR(160) NOT NULL,
          \`enabled\` TINYINT(1) NULL,
          \`display_order\` INT NULL,
          \`size\` VARCHAR(16) NULL,
          \`refresh_interval\` INT NULL,
          \`settings_json\` TEXT NULL,
          \`updated_at\` VARCHAR(40) NOT NULL,
          PRIMARY KEY (\`tenant_id\`, \`admin_id\`, \`widget_id\`),
          KEY \`idx_dash_user_lookup\` (\`tenant_id\`, \`admin_id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
        }
        else {
            await db.executeDdl(`
        CREATE TABLE IF NOT EXISTS "${orgTbl}" (
          "tenant_id" TEXT NOT NULL,
          "widget_id" TEXT NOT NULL,
          "enabled" INTEGER NOT NULL DEFAULT 1,
          "display_order" INTEGER NOT NULL DEFAULT 100,
          "size" TEXT NOT NULL DEFAULT 'small',
          "refresh_interval" INTEGER NOT NULL DEFAULT 300,
          "settings_json" TEXT NULL,
          "allowed_roles_json" TEXT NULL,
          "updated_by" TEXT NOT NULL DEFAULT 'system',
          "updated_at" TEXT NOT NULL,
          PRIMARY KEY ("tenant_id", "widget_id")
        )
      `);
            await db.executeDdl(`
        CREATE INDEX IF NOT EXISTS "idx_dash_org_tenant_order"
        ON "${orgTbl}" ("tenant_id", "display_order")
      `);
            await db.executeDdl(`
        CREATE TABLE IF NOT EXISTS "${userTbl}" (
          "tenant_id" TEXT NOT NULL,
          "admin_id" INTEGER NOT NULL,
          "widget_id" TEXT NOT NULL,
          "enabled" INTEGER NULL,
          "display_order" INTEGER NULL,
          "size" TEXT NULL,
          "refresh_interval" INTEGER NULL,
          "settings_json" TEXT NULL,
          "updated_at" TEXT NOT NULL,
          PRIMARY KEY ("tenant_id", "admin_id", "widget_id")
        )
      `);
            await db.executeDdl(`
        CREATE INDEX IF NOT EXISTS "idx_dash_user_lookup"
        ON "${userTbl}" ("tenant_id", "admin_id")
      `);
        }
    },
    async down(db) {
        if (await db.tableExists('dashboard_user_preferences')) {
            const tbl = db.table('dashboard_user_preferences');
            await db.executeDdl(db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${tbl}\`` : `DROP TABLE IF EXISTS "${tbl}"`);
        }
        if (await db.tableExists('dashboard_org_settings')) {
            const tbl = db.table('dashboard_org_settings');
            await db.executeDdl(db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${tbl}\`` : `DROP TABLE IF EXISTS "${tbl}"`);
        }
    },
};
