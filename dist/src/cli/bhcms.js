import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createAppPaths, ensurePrivateDirectories } from '../core/paths.js';
import { ConfigStore } from '../config/config-store.js';
import { DatabaseManager } from '../database/database-manager.js';
import { CmsLogger } from '../core/logger.js';
import { ReleaseManager } from '../core/release-manager.js';
import { AuditService } from '../services/audit-service.js';
import { BackupService } from '../updater/backup-service.js';
import { GitReleaseService } from '../updater/git-release-service.js';
function parseCliArgs(argv) {
    const [cmd = 'help', ...rest] = argv;
    const flags = {};
    for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (tok.startsWith('--')) {
            const k = tok.slice(2);
            const next = rest[i + 1];
            if (next && !next.startsWith('--')) {
                flags[k] = next;
                i++;
            }
            else {
                flags[k] = true;
            }
        }
    }
    return { cmd, flags };
}
function triggerPm2OrSupervisorRestart(releaseManager, appRoot, reason) {
    try {
        execFileSync('pm2', ['describe', 'baskethunt-cms'], { cwd: appRoot, stdio: 'ignore' });
        execFileSync('pm2', ['reload', 'ecosystem.config.cjs', '--env', 'production'], {
            cwd: appRoot,
            stdio: 'inherit',
        });
        return 'pm2 reload';
    }
    catch {
        releaseManager.requestApplicationReload(reason);
        return 'supervisor restart.request';
    }
}
async function verifyHealthEndpoint() {
    const host = process.env.HOST === '0.0.0.0' || !process.env.HOST ? '127.0.0.1' : process.env.HOST;
    const port = Number(process.env.PORT || 3000);
    const url = `http://${host}:${port}/livez`;
    for (let i = 0; i < 6; i++) {
        try {
            const res = await fetch(url);
            if (res.ok)
                return true;
        }
        catch {
            // Wait for restart
        }
        await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
}
async function main() {
    const { cmd, flags } = parseCliArgs(process.argv.slice(2));
    const paths = createAppPaths();
    ensurePrivateDirectories(paths);
    const configStore = new ConfigStore(paths);
    const cfg = configStore.load();
    const logger = new CmsLogger(paths.logsDir, cfg?.logLevel || 'info', false);
    const dbManager = new DatabaseManager(paths);
    if (cfg?.installed) {
        try {
            dbManager.connect(cfg.database);
        }
        catch {
            // Commands like check/download/logs still work if DB is temporarily unreachable
        }
    }
    const releaseManager = new ReleaseManager(paths);
    const audit = new AuditService(() => (dbManager.isConnected() ? dbManager.get() : null));
    const backupService = new BackupService(paths, () => dbManager.get());
    const gitService = new GitReleaseService({
        paths,
        configStore,
        getDb: () => (dbManager.isConnected() ? dbManager.get() : null),
        releaseManager,
        backupService,
        logger,
        audit,
    });
    try {
        if (cmd === 'status') {
            const state = gitService.getState();
            const pointer = releaseManager.getPointer();
            const build = gitService.getCurrentBuildInfo();
            const pendingMigrations = await gitService.inspectPendingMigrationsReadOnly().catch(() => null);
            console.log(JSON.stringify({
                installed: Boolean(cfg?.installed),
                activeRelease: pointer?.activeVersion || build.version,
                previousRelease: pointer?.previousVersion || null,
                currentCommitSha: pointer?.productionCommitSha || state.currentCommitSha,
                sourceCommitSha: pointer?.sourceCommitSha || build.sourceCommitSha,
                pendingReleaseId: state.pendingReleaseId,
                lastCheckAt: state.lastCheckAt,
                lastCheckStatus: state.lastCheckStatus,
                availableCommitSha: state.availableCommitSha,
                pendingMigrations,
                availableReleases: releaseManager.listAvailableReleases(),
            }, null, 2));
            return;
        }
        if (cmd === 'check') {
            const state = await gitService.checkForUpdates();
            console.log(JSON.stringify(state, null, 2));
            if (state.lastCheckStatus === 'error')
                process.exit(1);
            return;
        }
        if (cmd === 'download') {
            const state = await gitService.checkForUpdates();
            if (state.lastCheckStatus === 'up_to_date' && !flags.force) {
                console.log('[bhcms] Already running the latest production commit:', state.availableCommitSha);
                return;
            }
            const staged = state.pendingReleaseId && releaseManager.getRegistryEntry(state.pendingReleaseId);
            if (!flags.force && staged && staged.status === 'staged' && staged.validationStatus === 'valid' &&
                staged.productionCommitSha === state.availableCommitSha && releaseManager.releaseExists(staged.releaseId)) {
                console.log('[bhcms] Already staged:', staged.releaseId);
                return;
            }
            const entry = await gitService.downloadAndStageUpdate({
                skipNpmInstall: Boolean(flags['skip-npm']),
                actor: 'bhcms-cli',
            });
            console.log('[bhcms] Downloaded and staged release:', entry.releaseId);
            console.log(JSON.stringify(entry, null, 2));
            return;
        }
        if (cmd === 'activate') {
            const releaseId = typeof flags.release === 'string' ? flags.release : undefined;
            const approveRisky = Boolean(flags['approve-risky-migrations']);
            const skipRestart = Boolean(flags['no-restart']);
            const res = await gitService.activateRelease({
                releaseId,
                actor: 'bhcms-cli',
                approveRiskyMigrations: approveRisky,
                skipRestart: true,
            });
            let restartMethod = 'skipped';
            let healthy = null;
            if (!skipRestart) {
                restartMethod = triggerPm2OrSupervisorRestart(releaseManager, paths.appRoot, `Activated release ${res.pointer.activeVersion}`);
                healthy = await verifyHealthEndpoint();
            }
            console.log(JSON.stringify({
                ok: true,
                activeVersion: res.pointer.activeVersion,
                previousVersion: res.pointer.previousVersion,
                backupId: res.backupId,
                restartMethod,
                healthCheckOk: healthy,
            }, null, 2));
            return;
        }
        if (cmd === 'restart') {
            const method = triggerPm2OrSupervisorRestart(releaseManager, paths.appRoot, 'Manual bhcms restart');
            const healthy = await verifyHealthEndpoint();
            console.log(JSON.stringify({ ok: true, restartMethod: method, healthCheckOk: healthy }, null, 2));
            return;
        }
        if (cmd === 'rollback') {
            const target = typeof flags.release === 'string' ? flags.release : undefined;
            const skipRestart = Boolean(flags['no-restart']);
            const pointer = await gitService.rollbackRelease({
                targetReleaseId: target,
                actor: 'bhcms-cli',
                skipRestart: true,
            });
            let restartMethod = 'skipped';
            if (!skipRestart) {
                restartMethod = triggerPm2OrSupervisorRestart(releaseManager, paths.appRoot, `Rollback to ${pointer.activeVersion}`);
            }
            console.log(JSON.stringify({
                ok: true,
                activeVersion: pointer.activeVersion,
                previousVersion: pointer.previousVersion,
                restartMethod,
                note: 'Application release rolled back. Database schema migrations are preserved.',
            }, null, 2));
            return;
        }
        if (cmd === 'logs') {
            const lines = Number(flags.lines || 50);
            const entries = gitService.readDeployLogs(lines);
            if (entries.length === 0) {
                console.log('[bhcms] No deployment logs recorded yet.');
            }
            else {
                for (const l of entries)
                    console.log(l);
            }
            const stderrPath = paths.stderrLogFile;
            if (fs.existsSync(stderrPath)) {
                const stderrLines = fs.readFileSync(stderrPath, 'utf8').trim().split('\n').filter(Boolean).slice(-20);
                if (stderrLines.length > 0) {
                    console.log('--- log/stderr.log (tail) ---');
                    for (const l of stderrLines)
                        console.log(l);
                }
            }
            return;
        }
        console.log('Usage: bhcms <status|check|download|activate|restart|rollback|logs>');
    }
    finally {
        await dbManager.close().catch(() => { });
    }
}
main().catch((err) => {
    console.error('[bhcms] Error:', err instanceof Error ? err.message : err);
    process.exit(1);
});
