import { createAppPaths, ensurePrivateDirectories } from '../core/paths.js';
import { ConfigStore } from '../config/config-store.js';
import { DatabaseManager } from '../database/database-manager.js';
import { MigrationEngine } from '../database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../database/all-migrations.js';
async function runMigrations() {
    const approveRisky = process.argv.includes('--approve-risky');
    const dryRun = process.argv.includes('--inspect') || process.argv.includes('--dry-run');
    const paths = createAppPaths();
    ensurePrivateDirectories(paths);
    const configStore = new ConfigStore(paths);
    const cfg = configStore.load();
    if (!cfg?.installed) {
        console.log('[migrate] CMS is not installed yet (config/app.json missing). Run the web installer at /install first.');
        process.exit(0);
    }
    const dbManager = new DatabaseManager(paths);
    dbManager.connect(cfg.database);
    try {
        const engine = new MigrationEngine(dbManager.get(), paths.updateStateDir);
        if (dryRun) {
            const pending = await engine.inspectPending(ALL_CMS_MIGRATIONS);
            console.log(JSON.stringify({ ok: true, pending }, null, 2));
            return;
        }
        const results = await engine.runUp(ALL_CMS_MIGRATIONS, { allowRisky: approveRisky });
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
