export const DEFAULT_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
export class AutoUpdateScheduler {
    configStore;
    gitReleaseService;
    logger;
    intervalMs;
    timer = null;
    tickInProgress = false;
    constructor(opts) {
        this.configStore = opts.configStore;
        this.gitReleaseService = opts.gitReleaseService;
        this.logger = opts.logger;
        this.intervalMs = opts.intervalMs ?? (Number(process.env.BH_UPDATE_CHECK_INTERVAL_MS) || DEFAULT_CHECK_INTERVAL_MS);
    }
    start() {
        if (this.timer)
            return;
        this.timer = setInterval(() => {
            void this.runTick();
        }, this.intervalMs);
        this.timer.unref?.();
        this.logger.info('updater', 'Initialized 5-minute background update scheduler', {
            intervalMs: this.intervalMs,
        });
    }
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
    async runTick() {
        if (this.tickInProgress) {
            return { checked: false, downloaded: false, activated: false, reason: 'tick_in_progress' };
        }
        if (!this.configStore.isInstalled()) {
            return { checked: false, downloaded: false, activated: false, reason: 'not_installed' };
        }
        this.tickInProgress = true;
        let checked = false;
        let downloaded = false;
        let activated = false;
        try {
            const policy = this.gitReleaseService.getPolicy();
            const authorized = this.gitReleaseService.isGitHubAuthorized();
            if (authorized && policy.autoCheckEnabled) {
                const state = await this.gitReleaseService.checkForUpdates();
                checked = true;
                if (state.lastCheckStatus === 'update_available' && policy.autoDownloadEnabled) {
                    const alreadyStaged = state.pendingReleaseId &&
                        state.availableCommitSha &&
                        state.availableCommitSha.startsWith(state.pendingReleaseId.split('.').pop() || '___');
                    if (!alreadyStaged) {
                        await this.gitReleaseService.downloadAndStageUpdate({ actor: 'auto-updater' });
                        downloaded = true;
                    }
                }
            }
            const freshPolicy = this.gitReleaseService.getPolicy();
            const freshState = this.gitReleaseService.getState();
            // 1. Check scheduled installation window
            if (freshPolicy.scheduledAt) {
                const dueMs = Date.parse(freshPolicy.scheduledAt);
                if (!Number.isNaN(dueMs) && Date.now() >= dueMs) {
                    const targetId = freshPolicy.scheduledReleaseId || freshState.pendingReleaseId;
                    if (targetId) {
                        await this.gitReleaseService.activateRelease({
                            releaseId: targetId,
                            actor: freshPolicy.scheduledBy || 'scheduled-updater',
                            approveRiskyMigrations: freshPolicy.scheduledApproveRisky,
                        });
                        activated = true;
                        return { checked, downloaded, activated, reason: 'scheduled_activation' };
                    }
                }
            }
            // 2. Check automatic installation toggle (only if no risky migrations require approval)
            if (freshPolicy.autoInstallEnabled && freshState.pendingReleaseId) {
                const pendingMigs = await this.gitReleaseService.inspectPendingMigrationsReadOnly();
                if (pendingMigs.riskyCount === 0) {
                    await this.gitReleaseService.activateRelease({
                        releaseId: freshState.pendingReleaseId,
                        actor: 'auto-updater',
                        approveRiskyMigrations: false,
                    });
                    activated = true;
                    return { checked, downloaded, activated, reason: 'auto_install_activation' };
                }
                this.logger.warn('updater', 'Skipping automatic installation because risky migrations require approval', {
                    pendingReleaseId: freshState.pendingReleaseId,
                    riskyCount: pendingMigs.riskyCount,
                });
            }
            return { checked, downloaded, activated };
        }
        catch (err) {
            this.logger.warn('updater', 'Background update scheduler tick failed', {
                error: err instanceof Error ? err.message : String(err),
            });
            return {
                checked,
                downloaded,
                activated,
                reason: err instanceof Error ? err.message : String(err),
            };
        }
        finally {
            this.tickInProgress = false;
        }
    }
}
