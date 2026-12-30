import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { AppPaths } from '../core/paths.js';
import type { ConfigStore } from '../config/config-store.js';
import type { DatabaseAdapter } from '../database/types.js';
import type { ReleaseManager } from '../core/release-manager.js';
import type { MaintenanceMode } from '../middleware/maintenance.js';
import type { CmsLogger } from '../core/logger.js';
import type { AuditService } from '../services/audit-service.js';
import { MigrationEngine, loadJsonMigrationsFromDir } from '../database/migrations.js';
import { acquireExclusiveLock, releaseExclusiveLock } from '../database/schema-helpers.js';
import {
  checksumsSchema,
  evaluateManifestCompatibility,
  manifestSchema,
  type CompatibilityResult,
  type UpdateManifest,
} from './manifest.js';
import {
  loadTrustedPublicKeys,
  sha256Buffer,
  sha256File,
  verifyManifestSignature,
  type SignatureVerificationResult,
  type TrustedPublicKey,
} from './crypto.js';
import type { UpdateTrustStore } from './trust-store.js';
import { extractAndValidateZip } from './zip-validator.js';
import { BackupService } from './backup-service.js';
import {
  atomicWriteJson,
  getAvailableDiskBytes,
  removeDirectorySafe,
  resolveConfinedPath,
} from '../utilities/fs-safe.js';
import { ConflictError, UpdateError } from '../core/errors.js';

export interface StagedPackageInfo {
  stagedId: string;
  originalFileName: string;
  zipPath: string;
  extractDir: string;
  sizeBytes: number;
  manifest: UpdateManifest;
  signature: SignatureVerificationResult;
  compatibility: CompatibilityResult;
  releaseNotes: string;
  migrationFiles: string[];
  fileCount: number;
  checksumVerified: boolean;
  stagedAt: string;
}

export interface UpdateJobRecord {
  id: number;
  job_id: string;
  package_file: string;
  from_version: string;
  to_version: string;
  action: string;
  status: string;
  stage: string;
  progress: number;
  backup_id: string | null;
  error_message: string | null;
  started_by: string;
  started_at: string;
  completed_at: string | null;
}

export interface UpdateLogRecord {
  id: number;
  job_id: string;
  level: string;
  stage: string;
  message: string;
  created_at: string;
}

export interface UpdateHistoryRecord {
  id: number;
  job_id: string;
  action: string;
  from_version: string;
  to_version: string;
  status: string;
  backup_id: string | null;
  summary: string;
  release_notes: string | null;
  performed_by: string;
  started_at: string;
  completed_at: string;
}

export interface UpdateEngineOptions {
  paths: AppPaths;
  configStore: ConfigStore;
  getDb: () => DatabaseAdapter;
  releaseManager: ReleaseManager;
  maintenance: MaintenanceMode;
  backupService: BackupService;
  logger: CmsLogger;
  audit: AuditService;
  extraTrustedKeys?: TrustedPublicKey[];
  allowSameVersionReinstall?: boolean;
  skipAutoReload?: boolean;
  trustStore?: UpdateTrustStore;
}

export class UpdateEngine {
  private readonly opts: UpdateEngineOptions;
  private activeJobPromise: Promise<void> | null = null;

  constructor(opts: UpdateEngineOptions) {
    this.opts = opts;
  }

  private getStagedMetaPath(stagedId: string): string {
    if (!/^pkg_[a-f0-9]{16}$/.test(stagedId)) {
      throw new UpdateError('Invalid staged package identifier.', 'stage-lookup');
    }
    return resolveConfinedPath(this.opts.paths.updatesDir, `${stagedId}.json`);
  }

  public getStagedPackage(stagedId: string): StagedPackageInfo | null {
    try {
      const metaPath = this.getStagedMetaPath(stagedId);
      if (!fs.existsSync(metaPath)) return null;
      return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StagedPackageInfo;
    } catch {
      return null;
    }
  }

  public listStagedPackages(): StagedPackageInfo[] {
    if (!fs.existsSync(this.opts.paths.updatesDir)) return [];
    const files = fs
      .readdirSync(this.opts.paths.updatesDir)
      .filter((f) => /^pkg_[a-f0-9]{16}\.json$/.test(f))
      .sort()
      .reverse();
    const out: StagedPackageInfo[] = [];
    for (const f of files) {
      try {
        const info = JSON.parse(
          fs.readFileSync(path.join(this.opts.paths.updatesDir, f), 'utf8')
        ) as StagedPackageInfo;
        out.push(info);
      } catch {
        // Ignore broken metadata
      }
    }
    return out;
  }

  public clearStagedPackage(stagedId: string): void {
    const info = this.getStagedPackage(stagedId);
    if (!info) return;
    try {
      if (fs.existsSync(info.zipPath)) fs.unlinkSync(info.zipPath);
      removeDirectorySafe(info.extractDir, this.opts.paths.tempDir);
      fs.unlinkSync(this.getStagedMetaPath(stagedId));
    } catch {
      // Non-fatal cleanup
    }
  }

  /**
   * Steps 1-10: Validates uploaded ZIP structure, Ed25519 signature, SHA-256 checksums
   * of every file & migration, version compatibility, and disk space.
   */
  public async inspectAndStagePackage(
    uploadedZipPath: string,
    originalFileName: string,
    options?: { allowSameVersionReinstall?: boolean }
  ): Promise<StagedPackageInfo> {
    const stagedId = `pkg_${crypto.randomBytes(8).toString('hex')}`;
    const extractDir = resolveConfinedPath(this.opts.paths.tempDir, `stage_${stagedId}`);
    const permanentZipPath = resolveConfinedPath(this.opts.paths.updatesDir, `${stagedId}.zip`);

    fs.mkdirSync(this.opts.paths.updatesDir, { recursive: true, mode: 0o750 });
    fs.copyFileSync(uploadedZipPath, permanentZipPath);
    const stat = fs.statSync(permanentZipPath);

    try {
      // Extract into isolated private staging directory with full archive security checks
      const entries = await extractAndValidateZip(permanentZipPath, extractDir);

      // Required files check
      const manifestPath = path.join(extractDir, 'manifest.json');
      const sigPath = path.join(extractDir, 'manifest.sig');
      const checksumsPath = path.join(extractDir, 'checksums.json');

      if (!fs.existsSync(manifestPath)) {
        throw new UpdateError('Package is missing required manifest.json.', 'manifest-validation');
      }
      if (!fs.existsSync(checksumsPath)) {
        throw new UpdateError('Package is missing required checksums.json.', 'checksum-validation');
      }

      const manifestRaw = fs.readFileSync(manifestPath);
      let manifestJson: unknown;
      try {
        manifestJson = JSON.parse(manifestRaw.toString('utf8'));
      } catch {
        throw new UpdateError('manifest.json contains invalid JSON.', 'manifest-validation');
      }

      const manifestParsed = manifestSchema.safeParse(manifestJson);
      if (!manifestParsed.success) {
        throw new UpdateError(
          `Invalid manifest.json: ${manifestParsed.error.issues[0]?.message || 'schema error'}`,
          'manifest-validation'
        );
      }
      const manifest = manifestParsed.data;

      // Digital signature verification (must run BEFORE trusting any payload file)
      const sigRaw = fs.existsSync(sigPath) ? fs.readFileSync(sigPath, 'utf8') : '';
      const trustedKeys = loadTrustedPublicKeys(
        this.opts.paths.appRoot,
        this.opts.extraTrustedKeys,
        this.opts.paths.configDir
      );
      const signature = verifyManifestSignature(manifestRaw, sigRaw, trustedKeys);
      if (!signature.valid) {
        throw new UpdateError(signature.reason || 'Digital signature verification failed.', 'signature-validation');
      }
      if (signature.keyId && this.opts.trustStore) {
        await this.opts.trustStore.recordVerification(signature.keyId);
      }

      // Bind manifest -> checksums.json SHA-256
      const checksumsRaw = fs.readFileSync(checksumsPath);
      if (sha256Buffer(checksumsRaw) !== manifest.checksumsSha256) {
        throw new UpdateError(
          'checksums.json digest does not match signed manifest binding (possible tampering).',
          'checksum-validation'
        );
      }

      const checksumsParsed = checksumsSchema.safeParse(JSON.parse(checksumsRaw.toString('utf8')));
      if (!checksumsParsed.success) {
        throw new UpdateError('checksums.json has invalid structure.', 'checksum-validation');
      }
      const checksumMap = checksumsParsed.data.files;

      // Verify SHA-256 of EVERY file in release/ and migrations/ and detect unlisted extra files
      const actualFiles = entries.filter((e) => !e.isDirectory).map((e) => e.fileName);
      const payloadFiles = actualFiles.filter(
        (f) => f.startsWith('release/') || f.startsWith('migrations/') || f === 'changelog.md'
      );

      for (const relFile of payloadFiles) {
        const expectedHash = checksumMap[relFile];
        if (!expectedHash) {
          throw new UpdateError(`Unlisted file detected in package without checksum: "${relFile}"`, 'checksum-validation');
        }
        const diskPath = resolveConfinedPath(extractDir, relFile);
        const actualHash = await sha256File(diskPath);
        if (actualHash !== expectedHash) {
          throw new UpdateError(`Checksum mismatch for "${relFile}" (package tampered or corrupt).`, 'checksum-validation');
        }
      }
      for (const listedFile of Object.keys(checksumMap)) {
        if (!actualFiles.includes(listedFile)) {
          throw new UpdateError(`Package is missing file listed in checksums.json: "${listedFile}"`, 'checksum-validation');
        }
      }

      // Bind manifest -> migrations inventory SHA-256 if provided
      const migrationFiles = actualFiles.filter((f) => f.startsWith('migrations/')).sort();
      if (manifest.migrationsSha256) {
        const migPayload = migrationFiles.map((f) => `${f}:${checksumMap[f]}`).join('\n');
        if (sha256Buffer(migPayload) !== manifest.migrationsSha256) {
          throw new UpdateError('Migration inventory digest mismatch.', 'migration-validation');
        }
      }

      // Evaluate compatibility
      const currentVersion = this.opts.configStore.getCurrentVersion();
      const db = this.opts.getDb();
      const compatibility = evaluateManifestCompatibility({
        manifest,
        currentVersion,
        nodeVersion: process.version,
        dbDriver: db.driver,
        allowSameVersionReinstall:
          options?.allowSameVersionReinstall ?? this.opts.allowSameVersionReinstall,
      });

      // Check disk space (at least 3x uncompressed package or 32 MB)
      const totalBytes = entries.reduce((sum, e) => sum + e.uncompressedSize, 0);
      const requiredBytes = Math.max(32 * 1024 * 1024, totalBytes * 3);
      const freeBytes = getAvailableDiskBytes(this.opts.paths.sharedRoot);
      if (freeBytes >= 0 && freeBytes < requiredBytes) {
        compatibility.compatible = false;
        compatibility.reasons.push(
          `Insufficient disk space: requires ~${Math.ceil(requiredBytes / 1024 / 1024)} MB free.`
        );
      }

      const releaseNotesPath = path.join(extractDir, 'changelog.md');
      const releaseNotes = fs.existsSync(releaseNotesPath)
        ? fs.readFileSync(releaseNotesPath, 'utf8').slice(0, 20000)
        : manifest.description;

      const info: StagedPackageInfo = {
        stagedId,
        originalFileName: path.basename(originalFileName).slice(0, 120),
        zipPath: permanentZipPath,
        extractDir,
        sizeBytes: stat.size,
        manifest,
        signature,
        compatibility,
        releaseNotes,
        migrationFiles,
        fileCount: actualFiles.length,
        checksumVerified: true,
        stagedAt: new Date().toISOString(),
      };

      atomicWriteJson(this.getStagedMetaPath(stagedId), info, 0o600);
      return info;
    } catch (err) {
      // Remove invalid package files immediately
      try {
        if (fs.existsSync(permanentZipPath)) fs.unlinkSync(permanentZipPath);
        removeDirectorySafe(extractDir, this.opts.paths.tempDir);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  private acquireUpdateLock(jobId: string): void {
    acquireExclusiveLock(
      this.opts.paths.updateLockFile,
      { jobId },
      'Another update or rollback operation is already in progress.'
    );
  }

  private releaseUpdateLock(): void {
    releaseExclusiveLock(this.opts.paths.updateLockFile);
  }

  private async logJob(jobId: string, level: 'info' | 'warn' | 'error', stage: string, message: string): Promise<void> {
    const db = this.opts.getDb();
    this.opts.logger[level]('updater', `[${jobId}] ${stage}: ${message}`);
    try {
      await db.query(
        `INSERT INTO ${db.table('update_logs')} (job_id, level, stage, message, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [jobId, level, stage, message.slice(0, 2000), new Date().toISOString()]
      );
    } catch {
      // Keep job progressing even if log insert fails during schema rollback
    }
  }

  private async updateJob(
    jobId: string,
    patch: { status?: string; stage?: string; progress?: number; backupId?: string; errorMessage?: string | null; completedAt?: string | null }
  ): Promise<void> {
    const db = this.opts.getDb();
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status); }
    if (patch.stage !== undefined) { sets.push('stage = ?'); params.push(patch.stage); }
    if (patch.progress !== undefined) { sets.push('progress = ?'); params.push(patch.progress); }
    if (patch.backupId !== undefined) { sets.push('backup_id = ?'); params.push(patch.backupId); }
    if (patch.errorMessage !== undefined) { sets.push('error_message = ?'); params.push(patch.errorMessage); }
    if (patch.completedAt !== undefined) { sets.push('completed_at = ?'); params.push(patch.completedAt); }
    if (sets.length === 0) return;
    params.push(jobId);
    await db.query(
      `UPDATE ${db.table('update_jobs')} SET ${sets.join(', ')} WHERE job_id = ?`,
      params
    );
  }

  public isUpdateLocked(): boolean {
    return fs.existsSync(this.opts.paths.updateLockFile);
  }

  public async getJob(jobId: string): Promise<UpdateJobRecord | null> {
    const db = this.opts.getDb();
    const res = await db.query<UpdateJobRecord>(
      `SELECT * FROM ${db.table('update_jobs')} WHERE job_id = ? LIMIT 1`,
      [jobId]
    );
    return res.rows[0] || null;
  }

  public async getLatestJob(): Promise<UpdateJobRecord | null> {
    const db = this.opts.getDb();
    const res = await db.query<UpdateJobRecord>(
      `SELECT * FROM ${db.table('update_jobs')} ORDER BY id DESC LIMIT 1`
    );
    return res.rows[0] || null;
  }

  public async getJobLogs(jobId: string): Promise<UpdateLogRecord[]> {
    const db = this.opts.getDb();
    const res = await db.query<UpdateLogRecord>(
      `SELECT * FROM ${db.table('update_logs')} WHERE job_id = ? ORDER BY id ASC`,
      [jobId]
    );
    return res.rows;
  }

  public async getHistory(limit = 30): Promise<UpdateHistoryRecord[]> {
    const db = this.opts.getDb();
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const res = await db.query<UpdateHistoryRecord>(
      `SELECT * FROM ${db.table('update_history')} ORDER BY id DESC LIMIT ${safeLimit}`
    );
    return res.rows;
  }

  /**
   * Starts a persistent update job (runs asynchronously outside the HTTP request lifetime).
   * Returns jobId immediately so HTMX can poll real backend progress.
   */
  public async startUpdateJob(
    stagedId: string,
    actorEmail: string,
    testHooks?: { simulateBackupFailure?: boolean; simulateHealthFailure?: boolean; wait?: boolean }
  ): Promise<string> {
    const staged = this.getStagedPackage(stagedId);
    if (!staged) {
      throw new UpdateError('Staged update package was not found or expired.', 'preflight');
    }
    if (!staged.compatibility.compatible) {
      throw new UpdateError(
        `Update blocked due to incompatibility: ${staged.compatibility.reasons.join(' ')}`,
        'compatibility'
      );
    }

    const fromVersion = this.opts.configStore.getCurrentVersion();
    const toVersion = staged.manifest.version;
    const jobId = `upd_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(3).toString('hex')}`;

    this.acquireUpdateLock(jobId);
    const db = this.opts.getDb();
    const startedAt = new Date().toISOString();

    await db.query(
      `INSERT INTO ${db.table('update_jobs')}
        (job_id, package_file, from_version, to_version, action, status, stage, progress, backup_id, error_message, started_by, started_at, completed_at)
       VALUES (?, ?, ?, ?, 'upgrade', 'running', 'initializing', 5, NULL, NULL, ?, ?, NULL)`,
      [jobId, staged.originalFileName, fromVersion, toVersion, actorEmail, startedAt]
    );

    const jobPromise = this.runUpdateWorkflow(jobId, staged, fromVersion, actorEmail, startedAt, testHooks).finally(() => {
      this.releaseUpdateLock();
      this.activeJobPromise = null;
    });

    this.activeJobPromise = jobPromise;
    if (testHooks?.wait) {
      await jobPromise;
    } else {
      jobPromise.catch(() => {
        // Error already persisted in update_jobs / update_logs / update_history
      });
    }
    return jobId;
  }

  private async runUpdateWorkflow(
    jobId: string,
    staged: StagedPackageInfo,
    fromVersion: string,
    actorEmail: string,
    startedAt: string,
    testHooks?: { simulateBackupFailure?: boolean; simulateHealthFailure?: boolean }
  ): Promise<void> {
    const db = this.opts.getDb();
    const toVersion = staged.manifest.version;
    let backupId: string | null = null;
    let activatedPointer = false;
    let releaseDestDir: string | null = null;
    let migrationsRan = false;
    const previousPointer = this.opts.releaseManager.getPointer();

    try {
      await this.logJob(jobId, 'info', 'preflight', `Starting upgrade from v${fromVersion} to v${toVersion}`);

      // Step 15: Enter controlled maintenance mode
      this.opts.maintenance.enable(`Upgrading BasketHunt CMS to v${toVersion}`, jobId);
      await this.updateJob(jobId, { stage: 'maintenance', progress: 15 });
      await this.logJob(jobId, 'info', 'maintenance', 'Entered controlled maintenance mode.');

      // Step 17: Create and verify recoverable pre-update backup
      await this.updateJob(jobId, { stage: 'backup', progress: 28 });
      await this.logJob(jobId, 'info', 'backup', 'Creating verified pre-update backup...');
      const backup = await this.opts.backupService.createBackup({
        version: fromVersion,
        triggerType: 'pre-update',
        createdBy: actorEmail,
        simulateFailure: testHooks?.simulateBackupFailure,
      });
      backupId = backup.backup_id;
      await this.updateJob(jobId, { backupId, progress: 42 });
      await this.logJob(jobId, 'info', 'backup', `Verified backup created: ${backupId} (${backup.size_bytes} bytes).`);

      // Step 18: Prepare new release in isolated staging directory
      await this.updateJob(jobId, { stage: 'staging', progress: 55 });
      const releaseSrc = path.join(staged.extractDir, 'release');
      if (!fs.existsSync(releaseSrc)) {
        throw new UpdateError('Package is missing release/ directory.', 'staging');
      }
      releaseDestDir = resolveConfinedPath(this.opts.paths.releasesRoot, toVersion);
      fs.mkdirSync(this.opts.paths.releasesRoot, { recursive: true, mode: 0o750 });
      // Stage into an isolated sibling temp dir so existing release is never destroyed before validation/migrations (UPD-03)
      const stageTempDir = resolveConfinedPath(this.opts.paths.releasesRoot, `.staging-${toVersion}-${Date.now()}`);
      fs.cpSync(releaseSrc, stageTempDir, { recursive: true, force: true });
      await this.logJob(jobId, 'info', 'staging', `Staged release v${toVersion} into temporary isolated staging directory.`);

      // Step 19: Validate staged release integrity
      await this.updateJob(jobId, { stage: 'validate-release', progress: 65 });
      const stagedFiles = fs.readdirSync(stageTempDir);
      if (stagedFiles.length === 0) {
        removeDirectorySafe(stageTempDir, this.opts.paths.releasesRoot);
        throw new UpdateError('Staged release directory is empty.', 'validate-release');
      }
      // Verify release metadata marker if present
      let releaseMeta: { version?: string; product?: string; productionCommitSha?: string; sourceCommitSha?: string } = {};
      const releaseMetaPath = path.join(stageTempDir, 'release.json');
      if (fs.existsSync(releaseMetaPath)) {
        releaseMeta = JSON.parse(fs.readFileSync(releaseMetaPath, 'utf8')) as typeof releaseMeta;
        if (releaseMeta.version && releaseMeta.version !== toVersion) {
          removeDirectorySafe(stageTempDir, this.opts.paths.releasesRoot);
          throw new UpdateError(`Release metadata version mismatch: expected ${toVersion}, got ${releaseMeta.version}.`, 'validate-release');
        }
      }
      await this.logJob(jobId, 'info', 'validate-release', 'Staged release validation passed.');

      // Step 20: Execute validated declarative migrations
      await this.updateJob(jobId, { stage: 'migrations', progress: 75 });
      const migDir = path.join(staged.extractDir, 'migrations');
      const migrations = loadJsonMigrationsFromDir(migDir);
      if (migrations.length > 0) {
        migrationsRan = true;
        const engine = new MigrationEngine(db, this.opts.paths.updateStateDir);
        let migRes;
        try {
          migRes = await engine.runUp(migrations);
        } catch (migErr) {
          removeDirectorySafe(stageTempDir, this.opts.paths.releasesRoot);
          throw migErr;
        }
        await this.logJob(
          jobId,
          'info',
          'migrations',
          `Executed migrations: applied=[${migRes.applied.join(', ') || 'none'}] skipped=[${migRes.skipped.join(', ') || 'none'}]`
        );
      } else {
        await this.logJob(jobId, 'info', 'migrations', 'No database migrations required for this package.');
      }

      // Swap validated staging directory into releases/<toVersion> atomically (UPD-03)
      let backupPrevReleaseDir: string | null = null;
      if (fs.existsSync(releaseDestDir)) {
        backupPrevReleaseDir = resolveConfinedPath(this.opts.paths.tempDir, `old_rel_${toVersion}_${Date.now()}`);
        fs.renameSync(releaseDestDir, backupPrevReleaseDir);
      }
      try {
        fs.renameSync(stageTempDir, releaseDestDir);
        if (backupPrevReleaseDir) removeDirectorySafe(backupPrevReleaseDir, this.opts.paths.tempDir);
      } catch (swapErr) {
        if (backupPrevReleaseDir && fs.existsSync(backupPrevReleaseDir) && !fs.existsSync(releaseDestDir)) {
          fs.renameSync(backupPrevReleaseDir, releaseDestDir);
        }
        removeDirectorySafe(stageTempDir, this.opts.paths.releasesRoot);
        throw swapErr;
      }

      // Step 21: Activate new release pointer atomically (preserving commit SHAs when present)
      await this.updateJob(jobId, { stage: 'activate', progress: 86 });
      this.opts.releaseManager.switchReleaseAtomic(toVersion, actorEmail, undefined, {
        productionCommitSha: releaseMeta.productionCommitSha,
        sourceCommitSha: releaseMeta.sourceCommitSha,
      });
      activatedPointer = true;
      await this.logJob(jobId, 'info', 'activate', `Atomically switched current-release.json to v${toVersion}.`);

      // Step 23: Execute health check verification BEFORE committing
      await this.updateJob(jobId, { stage: 'health-check', progress: 93 });
      if (testHooks?.simulateHealthFailure) {
        throw new UpdateError('Simulated post-activation health check failure.', 'health-check');
      }
      const ping = await db.ping();
      if (!ping.ok) {
        throw new UpdateError('Database health check failed after activation.', 'health-check');
      }
      await this.logJob(jobId, 'info', 'health-check', `Health checks passed (DB latency ${ping.latencyMs}ms).`);

      // Step 25: Commit new version in config & installations table
      const completedAt = new Date().toISOString();
      this.opts.configStore.update({ version: toVersion });
      await db.query(
        `UPDATE ${db.table('installations')} SET version = ?, updated_at = ?`,
        [toVersion, completedAt]
      );

      // Copy applied migration JSONs to shared/migrations for audit history
      if (fs.existsSync(migDir)) {
        fs.cpSync(migDir, this.opts.paths.migrationsDir, { recursive: true, force: true });
      }

      // Record update history
      await db.query(
        `INSERT INTO ${db.table('update_history')}
          (job_id, action, from_version, to_version, status, backup_id, summary, release_notes, performed_by, started_at, completed_at)
         VALUES (?, 'upgrade', ?, ?, 'completed', ?, ?, ?, ?, ?, ?)`,
        [
          jobId,
          fromVersion,
          toVersion,
          backupId,
          `Upgraded BasketHunt Enterprise CMS from v${fromVersion} to v${toVersion}`,
          staged.releaseNotes,
          actorEmail,
          startedAt,
          completedAt,
        ]
      );

      await this.updateJob(jobId, {
        status: 'completed',
        stage: 'completed',
        progress: 100,
        completedAt,
      });
      await this.logJob(jobId, 'info', 'completed', `Upgrade to v${toVersion} committed successfully.`);

      await this.opts.audit.log({
        eventType: 'update.completed',
        actorEmail,
        summary: `Upgraded CMS from v${fromVersion} to v${toVersion}`,
        metadata: { jobId, backupId, fromVersion, toVersion },
      });

      // Prune old backups per retention policy
      const retention = this.opts.configStore.get()?.backupRetentionCount ?? 5;
      await this.opts.backupService.pruneOldBackups(retention);

      // Step 26 & 28: Exit maintenance & clean temp staged package
      this.opts.maintenance.disable();
      this.clearStagedPackage(staged.stagedId);

      // Step 22: Trigger graceful reload if requested & supervisor manages reloads
      if (staged.manifest.requiresRestart && !this.opts.skipAutoReload) {
        this.opts.releaseManager.requestApplicationReload(`Upgraded to v${toVersion}`);
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.logJob(jobId, 'error', 'failure', errorMessage);

      // Automatic recovery: restore previous release pointer and DB backup if mutated
      if (activatedPointer) {
        if (previousPointer) {
          atomicWriteJson(this.opts.paths.pointerFile, previousPointer, 0o640);
        } else {
          this.opts.releaseManager.switchReleaseAtomic(fromVersion, actorEmail, errorMessage);
        }
        await this.logJob(jobId, 'warn', 'auto-rollback', `Restored active release pointer to v${fromVersion}.`);
      }

      if (migrationsRan && backupId) {
        try {
          await this.opts.backupService.restoreBackup(backupId, { preserveSessions: true });
          await this.logJob(jobId, 'warn', 'auto-rollback', `Restored database state from verified backup ${backupId}.`);
        } catch (restoreErr) {
          await this.logJob(
            jobId,
            'error',
            'auto-rollback',
            `Database restore failed: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`
          );
        }
      }

      const completedAt = new Date().toISOString();
      try {
        await db.query(
          `INSERT INTO ${db.table('update_history')}
            (job_id, action, from_version, to_version, status, backup_id, summary, release_notes, performed_by, started_at, completed_at)
           VALUES (?, 'upgrade', ?, ?, 'failed', ?, ?, ?, ?, ?, ?)`,
          [
            jobId,
            fromVersion,
            toVersion,
            backupId,
            `Failed upgrading to v${toVersion}: ${errorMessage}`.slice(0, 500),
            staged.releaseNotes,
            actorEmail,
            startedAt,
            completedAt,
          ]
        );
        await this.updateJob(jobId, {
          status: 'failed',
          stage: 'rolled-back',
          progress: 100,
          errorMessage,
          completedAt,
        });
      } catch {
        // Ignore secondary logging error
      }

      await this.opts.audit.log({
        eventType: 'update.failed',
        actorEmail,
        summary: `Upgrade to v${toVersion} failed and rolled back`,
        metadata: { jobId, backupId, error: errorMessage },
      });

      this.opts.maintenance.disable();
    }
  }

  /**
   * Controlled rollback to a verified backup (restores DB, config, and release pointer).
   */
  public async rollbackToBackup(
    backupId: string,
    actorEmail: string
  ): Promise<{ jobId: string; restoredVersion: string; restoredTables: string[] }> {
    const backup = await this.opts.backupService.getBackupById(backupId);
    if (!backup) {
      throw new UpdateError(`Backup "${backupId}" not found.`, 'rollback', 404);
    }

    const fromVersion = this.opts.configStore.getCurrentVersion();
    const targetVersion = backup.version;
    const jobId = `rbk_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = new Date().toISOString();

    this.acquireUpdateLock(jobId);
    this.opts.maintenance.enable(`Rolling back BasketHunt CMS to v${targetVersion}`, jobId);

    try {
      const db = this.opts.getDb();
      await db.query(
        `INSERT INTO ${db.table('update_jobs')}
          (job_id, package_file, from_version, to_version, action, status, stage, progress, backup_id, error_message, started_by, started_at, completed_at)
         VALUES (?, ?, ?, ?, 'rollback', 'running', 'restoring-backup', 30, ?, NULL, ?, ?, NULL)`,
        [jobId, backup.file_path, fromVersion, targetVersion, backupId, actorEmail, startedAt]
      );

      // Verify target release exists (exact version dir, previous release pointer, registry match, or root install) (UPD-03)
      const prevPtrVer = this.opts.releaseManager.getPreviousVersion();
      const hasMatchingRelease =
        this.opts.releaseManager.releaseExists(targetVersion) ||
        (Boolean(prevPtrVer) && this.opts.releaseManager.releaseExists(prevPtrVer!)) ||
        this.opts.releaseManager.listAvailableReleases().some((relId) => {
          const entry = this.opts.releaseManager.getRegistryEntry(relId);
          return entry?.version === targetVersion || relId.startsWith(`${targetVersion}-`);
        });
      if (!hasMatchingRelease) {
        const rootPkg = path.join(this.opts.paths.appRoot, 'package.json');
        let rootVer: string | null = null;
        try {
          rootVer = fs.existsSync(rootPkg) ? JSON.parse(fs.readFileSync(rootPkg, 'utf8')).version : null;
        } catch {
          rootVer = null;
        }
        if (targetVersion !== rootVer) {
          throw new UpdateError(
            `Rollback target release "${targetVersion}" is missing from releases/ and does not match the root installation.`,
            'rollback-validate'
          );
        }
      }

      // Restore database & config snapshot (keep current session alive)
      const restored = await this.opts.backupService.restoreBackup(backupId, {
        restoreConfig: true,
        preserveSessions: true,
      });

      // Reload stored config cache
      this.opts.configStore.load();
      this.opts.configStore.update({ version: targetVersion });

      // Atomically switch release pointer back preserving commit SHAs if available
      const prevEntry = this.opts.releaseManager.getRegistryEntry(targetVersion);
      this.opts.releaseManager.switchReleaseAtomic(
        targetVersion,
        actorEmail,
        `Manual rollback from v${fromVersion} using backup ${backupId}`,
        {
          productionCommitSha: prevEntry?.productionCommitSha,
          sourceCommitSha: prevEntry?.sourceCommitSha,
        }
      );

      // Health verification
      const ping = await db.ping();
      if (!ping.ok) {
        throw new UpdateError('Database health check failed after rollback.', 'rollback-health');
      }

      const completedAt = new Date().toISOString();
      await db.query(
        `UPDATE ${db.table('installations')} SET version = ?, updated_at = ?`,
        [targetVersion, completedAt]
      );

      // Record rollback job & history (insert fresh since DB was restored to pre-update state)
      await db.query(
        `INSERT INTO ${db.table('update_history')}
          (job_id, action, from_version, to_version, status, backup_id, summary, release_notes, performed_by, started_at, completed_at)
         VALUES (?, 'rollback', ?, ?, 'completed', ?, ?, NULL, ?, ?, ?)`,
        [
          jobId,
          fromVersion,
          targetVersion,
          backupId,
          `Rolled back BasketHunt Enterprise CMS from v${fromVersion} to v${targetVersion}`,
          actorEmail,
          startedAt,
          completedAt,
        ]
      );

      await this.opts.audit.log({
        eventType: 'update.rollback',
        actorEmail,
        summary: `Rolled back CMS from v${fromVersion} to v${targetVersion}`,
        metadata: { jobId, backupId, restoredTables: restored.restoredTables.length },
      });

      this.opts.maintenance.disable();
      if (!this.opts.skipAutoReload) {
        this.opts.releaseManager.requestApplicationReload(`Rolled back to v${targetVersion}`);
      }

      return { jobId, restoredVersion: targetVersion, restoredTables: restored.restoredTables };
    } catch (err) {
      this.opts.maintenance.disable();
      throw err;
    } finally {
      this.releaseUpdateLock();
    }
  }
}
