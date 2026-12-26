import { createAppPaths, ensurePrivateDirectories } from '../core/paths.js';
import { ConfigStore } from '../config/config-store.js';
import { DatabaseManager } from '../database/database-manager.js';
import { MigrationEngine } from '../database/migrations.js';
import { initialSchemaMigration } from '../../migrations/0001_initial_schema.js';
import { enterpriseCmsSchemaMigration } from '../../migrations/0002_enterprise_cms_schema.js';
import { tenantIsolationAndBrandingMigration } from '../../migrations/0003_tenant_isolation_and_branding.js';
import { directoryStorageCommMigration } from '../../migrations/0004_directory_storage_comm_providers.js';
import { enterpriseRbacSamlIsolationMigration } from '../../migrations/0005_enterprise_rbac_saml_tenant_isolation.js';
import { centralMediaManagementMigration } from '../../migrations/0006_central_media_management.js';
import { vpnIpSecurityAndHealthMigration } from '../../migrations/0007_vpn_ip_security_and_health.js';
import { updateTrustAndTenantProfileMigration } from '../../migrations/0008_update_trust_and_tenant_profile.js';
async function runMigrations() {
    const paths = createAppPaths();
    ensurePrivateDirectories(paths);
    const configStore = new ConfigStore(paths);
    const cfg = configStore.load();
    if (!cfg?.installed) {
        console.log('[migrate] CMS is not installed yet (private/config/app.json missing). Run the web installer at /install first.');
        process.exit(0);
    }
    const dbManager = new DatabaseManager(paths);
    dbManager.connect(cfg.database);
    try {
        const engine = new MigrationEngine(dbManager.get(), paths.updateStateDir);
        const results = await engine.runUp([
            initialSchemaMigration,
            enterpriseCmsSchemaMigration,
            tenantIsolationAndBrandingMigration,
            directoryStorageCommMigration,
            enterpriseRbacSamlIsolationMigration,
            centralMediaManagementMigration,
            vpnIpSecurityAndHealthMigration,
            updateTrustAndTenantProfileMigration,
        ]);
        console.log(`[migrate] Applied ${results.applied.length} migration(s), skipped ${results.skipped.length} already-applied migration(s).`);
    }
    finally {
        await dbManager.close();
    }
}
runMigrations().catch((err) => {
    console.error('[migrate] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
});
