import { computeMigrationChecksum } from '../src/database/migrations.js';
/**
 * Migration 0005:
 * 1. Adds active_tenant_id to sessions so multi-tenant switching persists reliably in DB + cookie.
 * 2. Adds directory_apps_json to administrators so App Switcher renders only connected Accounts Directory apps.
 * 3. Adds permissions_json to roles to support granular custom RBAC role assignment persistence.
 */
export const enterpriseRbacSamlIsolationMigration = {
    id: '0005_enterprise_rbac_saml_tenant_isolation',
    description: 'Add session active_tenant_id, administrator directory_apps_json, and role permissions_json',
    checksum: computeMigrationChecksum('baskethunt-cms-0005-rbac-saml-isolation-v1.0.0'),
    reversible: false,
    async up(db) {
        const t = (name) => db.table(name);
        if (!(await db.columnExists('sessions', 'active_tenant_id'))) {
            if (db.driver === 'mariadb') {
                await db.executeDdl(`ALTER TABLE \`${t('sessions')}\` ADD COLUMN \`active_tenant_id\` VARCHAR(64) NULL AFTER \`oidc_id_token\``);
            }
            else {
                await db.executeDdl(`ALTER TABLE "${t('sessions')}" ADD COLUMN "active_tenant_id" TEXT NULL`);
            }
        }
        if (!(await db.columnExists('administrators', 'directory_apps_json'))) {
            if (db.driver === 'mariadb') {
                await db.executeDdl(`ALTER TABLE \`${t('administrators')}\` ADD COLUMN \`directory_apps_json\` TEXT NULL AFTER \`oidc_subject\``);
            }
            else {
                await db.executeDdl(`ALTER TABLE "${t('administrators')}" ADD COLUMN "directory_apps_json" TEXT NULL`);
            }
        }
        if (!(await db.columnExists('roles', 'permissions_json'))) {
            if (db.driver === 'mariadb') {
                await db.executeDdl(`ALTER TABLE \`${t('roles')}\` ADD COLUMN \`permissions_json\` TEXT NULL AFTER \`description\``);
            }
            else {
                await db.executeDdl(`ALTER TABLE "${t('roles')}" ADD COLUMN "permissions_json" TEXT NULL`);
            }
        }
    },
};
