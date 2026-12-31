import type { ConfigStore } from '../config/config-store.js';
import type { CmsLogger } from '../core/logger.js';
import type { ReleaseManager } from '../core/release-manager.js';
import type { BackupService } from './backup-service.js';
import type { GitReleaseService } from './git-release-service.js';
import type { PluginPackageService } from '../enterprise/plugin-package-service.js';
import { checkCmsCompatibility } from '../enterprise/plugin-hardening.js';

export const DEFAULT_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

export class AutoUpdateScheduler {
  private readonly configStore: ConfigStore;
  private readonly gitReleaseService: GitReleaseService;
  private readonly logger: CmsLogger;
  private readonly pluginPackages?: PluginPackageService;
  private readonly releaseManager?: ReleaseManager;
  private readonly backupService?: BackupService;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private tickInProgress = false;

  constructor(opts: {
    configStore: ConfigStore;
    gitReleaseService: GitReleaseService;
    logger: CmsLogger;
    pluginPackages?: PluginPackageService;
    releaseManager?: ReleaseManager;
    backupService?: BackupService;
    intervalMs?: number;
  }) {
    this.configStore = opts.configStore;
    this.gitReleaseService = opts.gitReleaseService;
    this.logger = opts.logger;
    this.pluginPackages = opts.pluginPackages;
    this.releaseManager = opts.releaseManager;
    this.backupService = opts.backupService;
    this.intervalMs = opts.intervalMs ?? (Number(process.env.BH_UPDATE_CHECK_INTERVAL_MS) || DEFAULT_CHECK_INTERVAL_MS);
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runTick();
    }, this.intervalMs);
    this.timer.unref?.();
    this.logger.info('updater', 'Initialized 5-minute background update scheduler', {
      intervalMs: this.intervalMs,
    });
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async runTick(): Promise<{
    checked: boolean;
    downloaded: boolean;
    activated: boolean;
    reason?: string;
  }> {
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

      if (authorized && policy.autoCheckEnabled) {
        const state = await this.gitReleaseService.checkForUpdates();
        checked = true;

        if (state.lastCheckStatus === 'update_available' && policy.autoDownloadEnabled) {
          const alreadyStaged =
            state.pendingReleaseId &&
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
    } catch (err) {
      this.logger.warn('updater', 'Background update scheduler tick failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        checked,
        downloaded,
        activated,
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.tickInProgress = false;
    }
  }
}
