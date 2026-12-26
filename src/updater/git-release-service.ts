import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import type { AppPaths } from '../core/paths.js';
import type { ConfigStore } from '../config/config-store.js';
import type { DatabaseAdapter } from '../database/types.js';
import type { ReleaseManager, ReleaseMigrationSummary, ReleaseRegistryEntry } from '../core/release-manager.js';
import type { BackupService } from './backup-service.js';
import type { CmsLogger } from '../core/logger.js';
import type { AuditService } from '../services/audit-service.js';
import { MigrationEngine } from '../database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../database/all-migrations.js';
import { acquireExclusiveLock, releaseExclusiveLock } from '../database/schema-helpers.js';
import { atomicWriteJson, readJsonIfExists, removeDirectorySafe, resolveConfinedPath } from '../utilities/fs-safe.js';
import { loadTrustedPublicKeys, verifyManifestSignature } from './crypto.js';
import { ConflictError, UpdateError } from '../core/errors.js';

export interface GitUpdateState {
  remoteUrl: string;
  branch: string;
  lastCheckAt: string | null;
  lastCheckStatus: 'never' | 'up_to_date' | 'update_available' | 'error';
  lastError: string | null;
  currentCommitSha: string | null;
  availableCommitSha: string | null;
  availableVersion: string | null;
  availableSourceCommitSha: string | null;
  availableBuildTimestamp: string | null;
  pendingReleaseId: string | null;
  downloadProgress: number;
  downloadStage: string | null;
}

export interface GitReleaseServiceOptions {
  paths: AppPaths;
  configStore: ConfigStore;
  getDb: () => DatabaseAdapter | null;
  releaseManager: ReleaseManager;
  backupService: BackupService;
  logger: CmsLogger;
  audit: AuditService;
}

function execFileAsync(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || stdout || err.message || String(err)).trim();
          reject(new Error(msg));
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

async function withNetworkRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts) {
        await new Promise((r) => setTimeout(r, i * 1500));
      }
    }
  }
  throw lastErr;
}

export class GitReleaseService {
  private readonly opts: GitReleaseServiceOptions;

  constructor(opts: GitReleaseServiceOptions) {
    this.opts = opts;
  }

  public getStatePath(): string {
    return path.join(this.opts.paths.updateStateDir, 'git-update-state.json');
  }

  public getDeployLogPath(): string {
    return path.join(this.opts.paths.logsDir, 'deployments.log');
  }

  public getLockPath(): string {
    return path.join(this.opts.paths.updateStateDir, 'git-release.lock');
  }

  private appendDeployLog(level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>): void {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      message,
      ...(meta ? { meta } : {}),
    });
    try {
      fs.mkdirSync(this.opts.paths.logsDir, { recursive: true, mode: 0o750 });
      fs.appendFileSync(this.getDeployLogPath(), line + '\n', { mode: 0o640 });
    } catch {
      // Non-fatal
    }
  }

  public readDeployLogs(limit = 80): string[] {
    const file = this.getDeployLogPath();
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-limit);
  }

  public resolveRemoteConfig(): { remoteUrl: string; branch: string; gitEnv: NodeJS.ProcessEnv } {
    const branch = (process.env.BH_GIT_PRODUCTION_BRANCH || 'production').trim();
    let remoteUrl = (process.env.BH_GIT_REMOTE_URL || '').trim();
    if (!remoteUrl) {
      try {
        remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
          cwd: this.opts.paths.appRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        remoteUrl = 'git@github.com:weesaalcummar/Node-CMS.git';
      }
    }

    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    };
    const deployKey = (process.env.BH_DEPLOY_KEY_PATH || '').trim();
    if (deployKey && fs.existsSync(deployKey)) {
      gitEnv.GIT_SSH_COMMAND = `ssh -i "${deployKey}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
    }

    return { remoteUrl, branch, gitEnv };
  }

  public getCurrentBuildInfo(): { version: string; commitSha: string | null; sourceCommitSha: string | null; buildTimestamp: string | null } {
    const pointer = this.opts.releaseManager.getPointer();
    const candidateDirs = [this.opts.paths.releaseDir, this.opts.paths.appRoot];
    for (const dir of candidateDirs) {
      const biPath = path.join(dir, 'BUILD-INFO.json');
      if (fs.existsSync(biPath)) {
        try {
          const bi = JSON.parse(fs.readFileSync(biPath, 'utf8')) as {
            version?: string;
            commitSha?: string;
            buildTimestampUtc?: string;
          };
          return {
            version: bi.version || this.opts.configStore.getCurrentVersion(),
            commitSha: pointer?.productionCommitSha || null,
            sourceCommitSha: pointer?.sourceCommitSha || bi.commitSha || null,
            buildTimestamp: bi.buildTimestampUtc || null,
          };
        } catch {
          // Continue
        }
      }
    }
    return {
      version: this.opts.configStore.getCurrentVersion(),
      commitSha: pointer?.productionCommitSha || null,
      sourceCommitSha: pointer?.sourceCommitSha || null,
      buildTimestamp: null,
    };
  }

  public getState(): GitUpdateState {
    const { remoteUrl, branch } = this.resolveRemoteConfig();
    const current = this.getCurrentBuildInfo();
    const saved = readJsonIfExists<GitUpdateState>(this.getStatePath());
    return {
      remoteUrl: saved?.remoteUrl || remoteUrl,
      branch: saved?.branch || branch,
      lastCheckAt: saved?.lastCheckAt || null,
      lastCheckStatus: saved?.lastCheckStatus || 'never',
      lastError: saved?.lastError || null,
      currentCommitSha: current.commitSha || saved?.currentCommitSha || null,
      availableCommitSha: saved?.availableCommitSha || null,
      availableVersion: saved?.availableVersion || null,
      availableSourceCommitSha: saved?.availableSourceCommitSha || null,
      availableBuildTimestamp: saved?.availableBuildTimestamp || null,
      pendingReleaseId: saved?.pendingReleaseId || null,
      downloadProgress: saved?.downloadProgress ?? 0,
      downloadStage: saved?.downloadStage || null,
    };
  }

  private saveState(patch: Partial<GitUpdateState>): GitUpdateState {
    fs.mkdirSync(this.opts.paths.updateStateDir, { recursive: true, mode: 0o750 });
    const next = { ...this.getState(), ...patch };
    atomicWriteJson(this.getStatePath(), next, 0o640);
    return next;
  }

  public async checkForUpdates(): Promise<GitUpdateState> {
    const { remoteUrl, branch, gitEnv } = this.resolveRemoteConfig();
    const now = new Date().toISOString();

    try {
      const res = await withNetworkRetry(() =>
        execFileAsync('git', ['ls-remote', '--heads', remoteUrl, branch], {
          cwd: this.opts.paths.appRoot,
          env: gitEnv,
          timeoutMs: 30_000,
        })
      );
      const firstLine = res.stdout.trim().split('\n')[0] || '';
      const remoteSha = firstLine.split(/\s+/)[0] || '';
      if (!/^[a-f0-9]{40}$/i.test(remoteSha)) {
        throw new Error(`Remote branch "${branch}" not found at ${remoteUrl}`);
      }

      const currentState = this.getState();
      const pointer = this.opts.releaseManager.getPointer();
      const activeSha = pointer?.productionCommitSha || currentState.currentCommitSha;
      const registryMatch = this.opts.releaseManager
        .listRegistry()
        .find((r) => r.productionCommitSha === remoteSha && r.status === 'active');

      const isUpToDate = Boolean((activeSha && activeSha === remoteSha) || registryMatch);

      this.appendDeployLog('info', 'Checked remote production branch', {
        remoteSha: remoteSha.slice(0, 12),
        isUpToDate,
      });

      return this.saveState({
        remoteUrl,
        branch,
        lastCheckAt: now,
        lastCheckStatus: isUpToDate ? 'up_to_date' : 'update_available',
        lastError: null,
        availableCommitSha: remoteSha,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendDeployLog('error', 'Update check failed', { error: msg });
      return this.saveState({
        remoteUrl,
        branch,
        lastCheckAt: now,
        lastCheckStatus: 'error',
        lastError: msg,
      });
    }
  }

  public async inspectPendingMigrationsReadOnly(): Promise<ReleaseMigrationSummary> {
    const db = this.opts.getDb();
    if (!db) {
      return { pendingCount: 0, additiveCount: 0, riskyCount: 0, migrations: [] };
    }
    const engine = new MigrationEngine(db, this.opts.paths.updateStateDir);
    const pending = await engine.inspectPending(ALL_CMS_MIGRATIONS);
    return {
      pendingCount: pending.length,
      additiveCount: pending.filter((p) => !p.requiresApproval).length,
      riskyCount: pending.filter((p) => p.requiresApproval).length,
      migrations: pending.map((p) => ({
        id: p.id,
        description: p.description,
        classification: p.classification,
        requiresApproval: p.requiresApproval,
      })),
    };
  }

  public async downloadAndStageUpdate(options?: { skipNpmInstall?: boolean; actor?: string }): Promise<ReleaseRegistryEntry> {
    acquireExclusiveLock(
      this.getLockPath(),
      { scope: 'git-download' },
      'Another update download or activation is currently in progress.'
    );

    const { remoteUrl, branch, gitEnv } = this.resolveRemoteConfig();
    const tempCloneDir = resolveConfinedPath(
      this.opts.paths.tempDir,
      `git_stage_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`
    );

    try {
      this.saveState({ downloadProgress: 10, downloadStage: 'fetching_remote_commit' });
      fs.mkdirSync(this.opts.paths.tempDir, { recursive: true, mode: 0o750 });

      await withNetworkRetry(() =>
        execFileAsync(
          'git',
          ['clone', '--depth', '1', '--branch', branch, '--single-branch', remoteUrl, tempCloneDir],
          { env: gitEnv, timeoutMs: 120_000 }
        )
      );

      const { stdout: shaOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: tempCloneDir });
      const commitSha = shaOut.trim();
      const shortSha = commitSha.slice(0, 8);
      const staged = this.opts.releaseManager.listRegistry().find(r =>
        r.productionCommitSha === commitSha && r.status === 'staged' && r.validationStatus === 'valid' &&
        this.opts.releaseManager.releaseExists(r.releaseId));
      if (staged) {
        this.saveState({pendingReleaseId: staged.releaseId, downloadProgress: 100, downloadStage:'staged'});
        return staged;
      }

      this.saveState({ downloadProgress: 30, downloadStage: 'validating_metadata' });
      const pkgPath = path.join(tempCloneDir, 'package.json');
      const lockPath = path.join(tempCloneDir, 'package-lock.json');
      if (!fs.existsSync(pkgPath) || !fs.existsSync(lockPath)) {
        throw new UpdateError('Remote production build is missing package.json or package-lock.json.', 'git-stage');
      }
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        version?: string;
        engines?: { node?: string };
      };
      const appVersion = semver.valid(pkg.version || '1.0.0') || '1.0.0';

      if (pkg.engines?.node && !semver.satisfies(process.version, pkg.engines.node)) {
        throw new UpdateError(
          `Node.js ${process.version} does not satisfy required engine range "${pkg.engines.node}".`,
          'node-compatibility'
        );
      }

      // Check required compiled runtime files
      const requiredFiles = [
        'app.cjs',
        'bootstrap/supervisor.mjs',
        'ecosystem.config.cjs',
        'dist/src/server.js',
        'dist/migrations/0001_initial_schema.js',
      ];
      for (const rel of requiredFiles) {
        if (!fs.existsSync(path.join(tempCloneDir, rel))) {
          throw new UpdateError(`Staged production release is missing required runtime file: ${rel}`, 'runtime-files');
        }
      }

      let sourceCommitSha: string | null = null;
      let buildTimestamp: string | null = null;
      const biPath = path.join(tempCloneDir, 'BUILD-INFO.json');
      if (fs.existsSync(biPath)) {
        const bi = JSON.parse(fs.readFileSync(biPath, 'utf8')) as {
          commitSha?: string;
          buildTimestampUtc?: string;
        };
        sourceCommitSha = bi.commitSha || null;
        buildTimestamp = bi.buildTimestampUtc || null;
      }

      // Verify optional release signature if present and trusted keys are configured
      let signatureVerified = false;
      const sigFile = path.join(tempCloneDir, 'RELEASE-SIGNATURE.sig');
      const sigManifest = path.join(tempCloneDir, 'BUILD-INFO.json');
      if (fs.existsSync(sigFile) && fs.existsSync(sigManifest)) {
        const trustedKeys = loadTrustedPublicKeys(this.opts.paths.appRoot, [], this.opts.paths.configDir);
        const sigRes = verifyManifestSignature(
          fs.readFileSync(sigManifest),
          fs.readFileSync(sigFile, 'utf8'),
          trustedKeys
        );
        if (!sigRes.valid) {
          throw new UpdateError(sigRes.reason || 'Release signature verification failed.', 'signature-validation');
        }
        signatureVerified = true;
      }

      // Build unique release ID compatible with bootstrap/supervisor.mjs
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const releaseId = `${appVersion}-b${stamp}.${shortSha}`;
      const targetReleaseDir = resolveConfinedPath(this.opts.paths.releasesRoot, releaseId);
      if (fs.existsSync(targetReleaseDir)) {
        throw new ConflictError(`Release directory ${releaseId} already exists. Refusing to overwrite.`);
      }

      fs.mkdirSync(this.opts.paths.releasesRoot, { recursive: true, mode: 0o750 });
      // Remove .git before moving into releases/
      fs.rmSync(path.join(tempCloneDir, '.git'), { recursive: true, force: true });
      fs.cpSync(tempCloneDir, targetReleaseDir, { recursive: true });

      // Install production dependencies strictly inside the isolated release directory
      if (!options?.skipNpmInstall) {
        this.saveState({ downloadProgress: 60, downloadStage: 'installing_prod_dependencies' });
        const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        await execFileAsync(npmBin, ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
          cwd: targetReleaseDir,
          timeoutMs: 180_000,
        });

        // Isolated startup preflight check
        this.saveState({ downloadProgress: 85, downloadStage: 'running_startup_preflight' });
        await execFileAsync(
          process.execPath,
          [
            '-e',
            `process.env.BH_APP_CJS_NO_AUTOBOOT='true'; const app = require('./app.cjs'); const r = app.startupPreflight(process.cwd()); if (!r.ok) { console.error(r.error); process.exit(1); }`,
          ],
          { cwd: targetReleaseDir, timeoutMs: 30_000 }
        );
      }

      const migrationRequirements = await this.inspectPendingMigrationsReadOnly();
      const releaseNotesPath = path.join(targetReleaseDir, 'DEPLOYMENT.md');
      const releaseNotes = fs.existsSync(releaseNotesPath)
        ? fs.readFileSync(releaseNotesPath, 'utf8').slice(0, 4000)
        : `Production release ${releaseId} (commit ${shortSha})`;

      const entry: ReleaseRegistryEntry = {
        releaseId,
        version: appVersion,
        productionCommitSha: commitSha,
        sourceCommitSha,
        buildTimestamp,
        downloadedAt: new Date().toISOString(),
        validationStatus: 'valid',
        signatureVerified,
        migrationRequirements,
        status: 'staged',
        releaseNotes,
      };
      this.opts.releaseManager.upsertRegistryEntry(entry);

      this.saveState({
        lastCheckAt: new Date().toISOString(),
        lastCheckStatus: 'update_available',
        lastError: null,
        availableCommitSha: commitSha,
        availableVersion: appVersion,
        availableSourceCommitSha: sourceCommitSha,
        availableBuildTimestamp: buildTimestamp,
        pendingReleaseId: releaseId,
        downloadProgress: 100,
        downloadStage: 'ready_for_activation',
      });

      this.appendDeployLog('info', `Staged release ${releaseId} cleanly`, {
        commitSha,
        actor: options?.actor || 'system',
        pendingMigrations: migrationRequirements.pendingCount,
      });

      if (options?.actor) {
        await this.opts.audit.log({
          eventType: 'release.staged',
          actorEmail: options.actor,
          ipAddress: 'cli-or-dashboard',
          summary: `Downloaded and staged production release ${releaseId} (${shortSha})`,
        });
      }

      return entry;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.saveState({
        downloadProgress: 0,
        downloadStage: 'failed',
        lastError: msg,
      });
      this.appendDeployLog('error', 'Failed to download/stage release', { error: msg });
      throw err;
    } finally {
      removeDirectorySafe(tempCloneDir, this.opts.paths.tempDir);
      releaseExclusiveLock(this.getLockPath());
    }
  }

  public async activateRelease(options: {
    releaseId?: string;
    actor: string;
    approveRiskyMigrations?: boolean;
    skipRestart?: boolean;
  }): Promise<{ pointer: ReturnType<ReleaseManager['switchReleaseAtomic']>; backupId: string | null }> {
    acquireExclusiveLock(
      this.getLockPath(),
      { scope: 'git-activate' },
      'Another deployment operation is currently active.'
    );

    try {
      const state = this.getState();
      const targetId = options.releaseId || state.pendingReleaseId;
      if (!targetId) {
        throw new UpdateError('No staged release is ready for activation. Run check/download first.', 'activate');
      }
      if (!this.opts.releaseManager.releaseExists(targetId)) {
        throw new UpdateError(`Staged release directory "${targetId}" does not exist.`, 'activate');
      }

      const regEntry = this.opts.releaseManager.getRegistryEntry(targetId);
      if (regEntry && regEntry.validationStatus !== 'valid') {
        throw new UpdateError(`Release ${targetId} failed validation and cannot be activated.`, 'activate');
      }

      const cfg = this.opts.configStore.get();
      if (!cfg?.installed) {
        throw new UpdateError('Cannot activate release: existing installation configuration (config/app.json) not found.', 'activate');
      }

      const db = this.opts.getDb();
      let backupId: string | null = null;
      if (db) {
        const ping = await db.ping();
        if (!ping.ok) {
          throw new UpdateError('Database connectivity check failed before activation.', 'activate');
        }

        const backup = await this.opts.backupService.createBackup({
          version: cfg.version,
          triggerType: 'pre-update',
          createdBy: options.actor,
        });
        backupId = backup.backup_id;

        const migEngine = new MigrationEngine(db, this.opts.paths.updateStateDir);
        const pending = await migEngine.inspectPending(ALL_CMS_MIGRATIONS);
        const risky = pending.filter((p) => p.requiresApproval);
        if (risky.length > 0 && !options.approveRiskyMigrations) {
          throw new UpdateError(
            `Activation blocked: ${risky.length} risky migration(s) require explicit administrative approval (${risky.map((r) => r.id).join(', ')}).`,
            'migration-approval'
          );
        }
        if (pending.length > 0) {
          await migEngine.runUp(ALL_CMS_MIGRATIONS, { allowRisky: Boolean(options.approveRiskyMigrations) });
        }
      }

      const prevPointer = this.opts.releaseManager.getPointer();
      let pointer;
      try {
        pointer = this.opts.releaseManager.switchReleaseAtomic(targetId, options.actor, undefined, {
          productionCommitSha: regEntry?.productionCommitSha,
          sourceCommitSha: regEntry?.sourceCommitSha,
        });
      } catch (err) {
        if (prevPointer?.activeVersion) {
          this.opts.releaseManager.switchReleaseAtomic(
            prevPointer.activeVersion,
            options.actor,
            'Automatic recovery after switch failure'
          );
        }
        throw err;
      }

      this.saveState({
        currentCommitSha: regEntry?.productionCommitSha || state.currentCommitSha,
        pendingReleaseId: null,
        lastCheckStatus: 'up_to_date',
        downloadStage: 'activated',
      });

      this.appendDeployLog('info', `Activated release ${targetId}`, {
        actor: options.actor,
        backupId,
      });

      await this.opts.audit.log({
        eventType: 'release.activated',
        actorEmail: options.actor,
        ipAddress: 'cli-or-dashboard',
        summary: `Activated production release ${targetId} (backup=${backupId || 'none'})`,
      });

      if (!options.skipRestart) {
        this.opts.releaseManager.requestApplicationReload(`Activated release ${targetId}`);
      }

      return { pointer, backupId };
    } finally {
      releaseExclusiveLock(this.getLockPath());
    }
  }

  public async rollbackRelease(options: {
    targetReleaseId?: string;
    actor: string;
    reason?: string;
    skipRestart?: boolean;
  }): Promise<ReturnType<ReleaseManager['switchReleaseAtomic']>> {
    acquireExclusiveLock(
      this.getLockPath(),
      { scope: 'git-rollback' },
      'Another deployment operation is currently active.'
    );

    try {
      const targetId = options.targetReleaseId || this.opts.releaseManager.getPreviousVersion();
      if (!targetId) {
        throw new UpdateError('No previous release is available for rollback.', 'rollback');
      }
      if (!this.opts.releaseManager.releaseExists(targetId)) {
        throw new UpdateError(`Target rollback release "${targetId}" is missing from releases/.`, 'rollback');
      }

      const regEntry = this.opts.releaseManager.getRegistryEntry(targetId);
      const pointer = this.opts.releaseManager.switchReleaseAtomic(
        targetId,
        options.actor,
        options.reason || `Manual rollback to ${targetId}`,
        {
          productionCommitSha: regEntry?.productionCommitSha,
          sourceCommitSha: regEntry?.sourceCommitSha,
        }
      );

      this.saveState({
        currentCommitSha: regEntry?.productionCommitSha || null,
        downloadStage: 'rolled_back',
      });

      this.appendDeployLog('warn', `Rolled back active release to ${targetId}`, {
        actor: options.actor,
        reason: options.reason || 'manual',
      });

      await this.opts.audit.log({
        eventType: 'release.rolled_back',
        actorEmail: options.actor,
        ipAddress: 'cli-or-dashboard',
        summary: `Rolled back active release to ${targetId} (Note: database schema migrations are preserved)`,
      });

      if (!options.skipRestart) {
        this.opts.releaseManager.requestApplicationReload(`Rollback to ${targetId}`);
      }

      return pointer;
    } finally {
      releaseExclusiveLock(this.getLockPath());
    }
  }
}
