import type { FastifyInstance } from 'fastify';
import type { AppPaths } from './paths.js';
import type { ConfigStore } from '../config/config-store.js';
import type { DatabaseManager } from '../database/database-manager.js';
import type { CmsLogger } from './logger.js';
import type { ReleaseManager } from './release-manager.js';
import type { MaintenanceMode } from '../middleware/maintenance.js';
import type { SessionService, ActiveSession } from '../auth/session.js';
import type { LoginRateLimiter } from '../auth/rate-limiter.js';
import type { AuditService } from '../services/audit-service.js';
import type { BackgroundTaskService } from '../services/background-task-service.js';
import type { BackupService } from '../updater/backup-service.js';
import type { UpdateEngine } from '../updater/update-engine.js';
import type { UpdateTrustStore } from '../updater/trust-store.js';
import type { GitReleaseService } from '../updater/git-release-service.js';
import type { AutoUpdateScheduler } from '../updater/auto-update-scheduler.js';
import type { InstallerService } from '../installer/installer-service.js';
import type { SecretsVaultService } from '../enterprise/crypto-vault.js';
import type { IpPolicyService } from '../enterprise/ip-policy.js';
import type { JobsAndCacheService } from '../enterprise/jobs-cache.js';
import type { WebhookService } from '../enterprise/webhook-service.js';
import type { MigrationCenterService } from '../enterprise/migration-service.js';
import type { MediaService } from '../enterprise/media-service.js';
import type { PluginPackageService } from '../enterprise/plugin-package-service.js';

export interface AppContext {
  paths: AppPaths;
  configStore: ConfigStore;
  dbManager: DatabaseManager;
  logger: CmsLogger;
  releaseManager: ReleaseManager;
  maintenance: MaintenanceMode;
  sessions: SessionService;
  rateLimiter: LoginRateLimiter;
  audit: AuditService;
  backgroundTasks: BackgroundTaskService;
  backupService: BackupService;
  updateEngine: UpdateEngine;
  updateTrustStore: UpdateTrustStore;
  gitReleaseService: GitReleaseService;
  autoUpdateScheduler: AutoUpdateScheduler;
  installerService: InstallerService;
  vault: SecretsVaultService;
  ipPolicy: IpPolicyService;
  jobsCache: JobsAndCacheService;
  webhooks: WebhookService;
  migrationCenter: MigrationCenterService;
  media: MediaService;
  pluginPackages: PluginPackageService;
  bootTime: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    cmsSession?: ActiveSession | null;
    csrfToken?: string;
  }
  interface FastifyInstance {
    ctx: AppContext;
  }
}

export type FastifyApp = FastifyInstance;
