import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_AUTO_CHECK_INTERVAL_HOURS } from './git-release-service.js';
import { checkCmsCompatibility } from '../enterprise/plugin-hardening.js';
export const DEFAULT_CHECK_INTERVAL_MS = DEFAULT_AUTO_CHECK_INTERVAL_HOURS * 60 * 60 * 1000; // 24 hours (rolling)
export const DEFAULT_SCHEDULER_TICK_MS = 60 * 1000; // lightweight 1-minute due check; never polls GitHub unless due
const AUTO_CHECK_LOCK_TTL_MS = 10 * 60 * 1000;
export class AutoUpdateScheduler {
    configStore;
    gitReleaseService;
    logger;
    pluginPackages;
    releaseManager;
    backupService;
    intervalMs;
    nowFn;
    lockFilePath;
    timer = null;
    tickInProgress = false;
    constructor(opts) {
        this.configStore = opts.configStore;
        this.gitReleaseService = opts.gitReleaseService;
        this.logger = opts.logger;
        this.pluginPackages = opts.pluginPackages;
        this.releaseManager = opts.releaseManager;
        this.backupService = opts.backupService;
        this.intervalMs = opts.intervalMs ?? (Number(process.env.BH_UPDATE_TICK_INTERVAL_MS) || DEFAULT_SCHEDULER_TICK_MS);
        this.nowFn = opts.nowFn ?? (() => Date.now());
        this.lockFilePath =
            opts.lockFilePath ??
                (opts.gitReleaseService.getPolicyPath
                    ? path.join(path.dirname(opts.gitReleaseService.getPolicyPath()), 'auto-check.lock')
                    : undefined);
    }
    start() {
        if (this.timer)
            return;
        // Ensure a persisted nextAutoCheckAt exists without triggering an unnecessary startup check
        try {
            const policy = this.gitReleaseService.getPolicy();
            const intervalMs = (policy.autoCheckIntervalHours || DEFAULT_AUTO_CHECK_INTERVAL_HOURS) * 3600_000;
            const now = this.nowFn();
            if (policy.autoCheckEnabled && !policy.nextAutoCheckAt) {
                this.gitReleaseService.updatePolicy({
                    nextAutoCheckAt: new Date(now + intervalMs).toISOString(),
                });
            }
            else if (policy.autoCheckEnabled && policy.nextAutoCheckAt) {
                const nextMs = Date.parse(policy.nextAutoCheckAt);
                // Handle backward clock jump: clamp overly distant nextAutoCheckAt back to interval
                if (Number.isNaN(nextMs) || nextMs - now > intervalMs + 60_000) {
                    this.gitReleaseService.updatePolicy({
                        nextAutoCheckAt: new Date(now + intervalMs).toISOString(),
                    });
                }
            }
        }
        catch {
            // Non-fatal during startup
        }
        this.timer = setInterval(() => {
            void this.runTick();
        }, this.intervalMs);
        this.timer.unref?.();
        this.logger.info('updater', 'Initialized rolling background update scheduler', {
            tickIntervalMs: this.intervalMs,
        });
    }
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
    tryAcquireLock(nowMs) {
        if (!this.lockFilePath)
            return true;
        try {
            fs.mkdirSync(path.dirname(this.lockFilePath), { recursive: true, mode: 0o750 });
            const payload = {
                pid: process.pid,
                startedAt: new Date(nowMs).toISOString(),
                expiresAtMs: nowMs + AUTO_CHECK_LOCK_TTL_MS,
            };
            fs.writeFileSync(this.lockFilePath, JSON.stringify(payload), { flag: 'wx', mode: 0o640 });
            return true;
        }
        catch (err) {
            if (err.code !== 'EEXIST')
                return false;
            // Recover stale/expired lock safely
            try {
                const existing = JSON.parse(fs.readFileSync(this.lockFilePath, 'utf8'));
                const expired = typeof existing.expiresAtMs !== 'number' || nowMs >= existing.expiresAtMs;
                let deadPid = false;
                if (typeof existing.pid === 'number' && existing.pid > 0 && existing.pid !== process.pid) {
                    try {
                        process.kill(existing.pid, 0);
                    }
                    catch (killErr) {
                        if (killErr.code === 'ESRCH')
                            deadPid = true;
                    }
                }
                if (expired || deadPid) {
                    fs.unlinkSync(this.lockFilePath);
                    const payload = {
                        pid: process.pid,
                        startedAt: new Date(nowMs).toISOString(),
                        expiresAtMs: nowMs + AUTO_CHECK_LOCK_TTL_MS,
                    };
                    fs.writeFileSync(this.lockFilePath, JSON.stringify(payload), { flag: 'wx', mode: 0o640 });
                    return true;
                }
            }
            catch {
                return false;
            }
            return false;
        }
    }
    releaseLock() {
        if (!this.lockFilePath)
            return;
        try {
            if (fs.existsSync(this.lockFilePath)) {
                const existing = JSON.parse(fs.readFileSync(this.lockFilePath, 'utf8'));
                if (!existing.pid || existing.pid === process.pid) {
                    fs.unlinkSync(this.lockFilePath);
                }
            }
        }
        catch {
            // Non-fatal
        }
    }
    isCheckDue(nowMs = this.nowFn()) {
        const policy = this.gitReleaseService.getPolicy();
        if (!policy.autoCheckEnabled)
            return false;
        const intervalMs = (policy.autoCheckIntervalHours || DEFAULT_AUTO_CHECK_INTERVAL_HOURS) * 3600_000;
        if (policy.nextAutoCheckAt) {
            const nextMs = Date.parse(policy.nextAutoCheckAt);
            if (Number.isNaN(nextMs) || nextMs - nowMs > intervalMs + 60_000) {
                this.gitReleaseService.updatePolicy({
                    nextAutoCheckAt: new Date(nowMs + intervalMs).toISOString(),
                    retryAfterAt: null,
                });
                return false;
            }
        }
        if (policy.retryAfterAt) {
            const retryMs = Date.parse(policy.retryAfterAt);
            if (!Number.isNaN(retryMs) && nowMs < retryMs)
                return false;
        }
        if (!policy.nextAutoCheckAt) {
            this.gitReleaseService.updatePolicy({
                nextAutoCheckAt: new Date(nowMs + intervalMs).toISOString(),
            });
            return false;
        }
        return nowMs >= Date.parse(policy.nextAutoCheckAt);
    }
    async runTick() {
        if (this.tickInProgress) {
            return { checked: false, downloaded: false, activated: false, reason: 'tick_in_progress' };
        }
        if (!this.configStore.isInstalled()) {
            return { checked: false, downloaded: false, activated: false, reason: 'not_installed' };
        }
        const nowMs = this.nowFn();
        if (!this.tryAcquireLock(nowMs)) {
            return { checked: false, downloaded: false, activated: false, reason: 'locked_by_other_process' };
        }
        this.tickInProgress = true;
        let checked = false;
        let downloaded = false;
        let activated = false;
        try {
            // 0. Execute scheduled backup if due (catch-up safe after idle suspension)
            if (this.backupService) {
                await this.backupService.runScheduledBackupIfDue(this.configStore.getCurrentVersion()).catch((bErr) => {
                    this.logger.warn('updater', 'Scheduled backup execution failed', {
                        error: bErr instanceof Error ? bErr.message : String(bErr),
                    });
                });
            }
            const policy = this.gitReleaseService.getPolicy();
            const authorized = this.gitReleaseService.isGitHubAuthorized();
            const intervalMs = (policy.autoCheckIntervalHours || DEFAULT_AUTO_CHECK_INTERVAL_HOURS) * 3600_000;
            if (authorized && policy.autoCheckEnabled && this.isCheckDue(nowMs)) {
                const attemptIso = new Date(nowMs).toISOString();
                const nextIso = new Date(nowMs + intervalMs).toISOString();
                this.gitReleaseService.updatePolicy({
                    lastAutoAttemptAt: attemptIso,
                    nextAutoCheckAt: nextIso,
                });
                try {
                    const state = await this.gitReleaseService.checkForUpdates();
                    checked = true;
                    if (state.lastCheckStatus === 'error') {
                        const failures = (policy.consecutiveFailures || 0) + 1;
                        const retryAfterMs = Math.min(intervalMs * 2, Math.max(intervalMs, failures * intervalMs));
                        this.gitReleaseService.updatePolicy({
                            lastCheckResult: state.lastError || 'error',
                            consecutiveFailures: failures,
                            retryAfterAt: new Date(nowMs + retryAfterMs).toISOString(),
                            nextAutoCheckAt: new Date(nowMs + retryAfterMs).toISOString(),
                        });
                    }
                    else {
                        this.gitReleaseService.updatePolicy({
                            lastAutoSuccessAt: attemptIso,
                            lastCheckResult: state.lastCheckStatus,
                            consecutiveFailures: 0,
                            retryAfterAt: null,
                            nextAutoCheckAt: nextIso,
                        });
                    }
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
                catch (checkErr) {
                    const failures = (policy.consecutiveFailures || 0) + 1;
                    const retryAfterMs = intervalMs;
                    this.gitReleaseService.updatePolicy({
                        lastCheckResult: checkErr instanceof Error ? checkErr.message : String(checkErr),
                        consecutiveFailures: failures,
                        retryAfterAt: new Date(nowMs + retryAfterMs).toISOString(),
                        nextAutoCheckAt: new Date(nowMs + retryAfterMs).toISOString(),
                    });
                    throw checkErr;
                }
            }
            const freshPolicy = this.gitReleaseService.getPolicy();
            const freshState = this.gitReleaseService.getState();
            // 1. Check scheduled installation window
            if (freshPolicy.scheduledAt) {
                const dueMs = Date.parse(freshPolicy.scheduledAt);
                if (!Number.isNaN(dueMs) && nowMs >= dueMs) {
                    const targetId = freshPolicy.scheduledReleaseId || freshState.pendingReleaseId;
                    if (targetId) {
                        if (this.pluginPackages) {
                            const targetRel = this.releaseManager?.getRegistryEntry(targetId);
                            const targetVer = targetRel?.version || targetId;
                            const compat = checkCmsCompatibility(this.pluginPackages, targetVer);
                            if (!compat.compatible) {
                                this.logger.warn('updater', 'Blocked scheduled activation due to plugin incompatibility', {
                                    targetId,
                                    targetVer,
                                    incompatible: compat.incompatible.map((i) => i.pluginId),
                                });
                                return {
                                    checked,
                                    downloaded,
                                    activated: false,
                                    reason: `plugin_incompatible:${compat.incompatible.map((i) => i.pluginId).join(',')}`,
                                };
                            }
                        }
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
                if (this.pluginPackages) {
                    const targetRel = this.releaseManager?.getRegistryEntry(freshState.pendingReleaseId);
                    const targetVer = targetRel?.version || freshState.pendingReleaseId;
                    const compat = checkCmsCompatibility(this.pluginPackages, targetVer);
                    if (!compat.compatible) {
                        this.logger.warn('updater', 'Skipping automatic installation due to plugin incompatibility', {
                            pendingReleaseId: freshState.pendingReleaseId,
                            incompatible: compat.incompatible.map((i) => i.pluginId),
                        });
                        return {
                            checked,
                            downloaded,
                            activated: false,
                            reason: `plugin_incompatible:${compat.incompatible.map((i) => i.pluginId).join(',')}`,
                        };
                    }
                }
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
            this.releaseLock();
        }
    }
}
