import { activationQueue } from './activation-queue.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import semver from 'semver';
import { pipeline } from 'node:stream/promises';
import { CMS_VERSION, MAX_UPLOAD_SIZE_BYTES, PRODUCT_NAME } from '../core/constants.js';
import { getBuildFingerprint, getReleaseAssetChecksums } from '../core/release-assets.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp, verifyCsrfToken } from '../middleware/security.js';
import { verifyPassword } from '../auth/password.js';
import { formatBytes } from '../utilities/format.js';
import { loadTrustedPublicKeys } from '../updater/crypto.js';
import { registerUpdateSecurityRoutes } from './update-security-routes.js';
import { resolveConfinedPath } from '../utilities/fs-safe.js';
import { buildEnterpriseViewData } from '../enterprise/enterprise-context.js';
import { requirePermission } from '../enterprise/rbac-service.js';
import { checkCmsCompatibility } from '../enterprise/plugin-hardening.js';
import { getStructuredReleaseMetadata, isReleaseCompatibleWithInstalled } from './release-catalog.js';
export function registerUpdaterRoutes(app, ctx) {
    registerUpdateSecurityRoutes(app, ctx);
    const queue = activationQueue(app, ctx);
    // Register functional retry handlers preserving original task parameters
    const runBackupTask = (category, encrypt, actorEmail, ipAddress, tenantId) => ctx.backgroundTasks.startTask({
        type: 'backup.create',
        title: `Create ${category} backup`,
        category: 'backup',
        tenantId: tenantId ?? null,
        permission: 'platform:update:execute',
        actorEmail,
        idempotencyKey: `backup.create:${category}:${encrypt ? 'enc' : 'plain'}`,
        retryable: true,
        cancellable: false,
        initialStage: 'Preparing backup',
        initialMessage: 'Starting backup job…',
        meta: { category, encrypt },
        runner: async (tctx) => {
            tctx.updateProgress({ stage: 'Creating backup', message: `Capturing ${category} snapshot…`, progress: null });
            const backup = await ctx.backupService.createBackup({
                version: ctx.configStore.getCurrentVersion(),
                triggerType: 'manual',
                category,
                encrypt,
                createdBy: actorEmail,
            });
            await ctx.audit.log({
                eventType: 'backup.created',
                actorEmail,
                ipAddress: ipAddress || '127.0.0.1',
                summary: `Created ${category}${encrypt ? ' encrypted' : ''} backup ${backup.backup_id} (v${backup.version})`,
            });
            return {
                stage: 'Completed',
                message: `Backup ${backup.backup_id} (v${backup.version}) created.`,
                backupId: backup.backup_id,
                version: backup.version,
            };
        },
    });
    const runCheckUpdatesTask = (actorEmail, ipAddress, tenantId) => ctx.backgroundTasks.startTask({
        type: 'update.check',
        title: 'Check for CMS updates',
        category: 'updates',
        tenantId: tenantId ?? null,
        permission: 'platform:update:execute',
        actorEmail,
        idempotencyKey: 'update.check:active',
        retryable: true,
        cancellable: false,
        initialStage: 'Checking for updates',
        initialMessage: 'Checking for updates…',
        runner: async (tctx) => {
            tctx.updateProgress({ stage: 'Checking for updates', message: 'Contacting release repository…', progress: null });
            const state = await ctx.gitReleaseService.checkForUpdates();
            await ctx.audit.log({
                eventType: 'release.check',
                actorEmail,
                ipAddress: ipAddress || '127.0.0.1',
                summary: `Checked production branch (${state.lastCheckStatus})`,
            });
            if (state.lastCheckStatus === 'error') {
                throw new Error(state.lastError || 'Unable to check for updates.');
            }
            const isAvailable = state.lastCheckStatus === 'update_available';
            return {
                stage: isAvailable ? 'Update available' : 'Up to date',
                message: isAvailable
                    ? `Update v${state.availableVersion || 'new'} is available.`
                    : 'Your CMS is up to date.',
                state,
            };
        },
    });
    const runDownloadAssetTask = (actorEmail, ipAddress, tenantId) => ctx.backgroundTasks.startTask({
        type: 'update.download_asset',
        title: 'Download & verify release ZIP',
        category: 'updates',
        tenantId: tenantId ?? null,
        permission: 'platform:update:execute',
        actorEmail,
        idempotencyKey: 'update.download_asset:latest',
        retryable: true,
        cancellable: false,
        initialStage: 'Preparing download',
        initialMessage: 'Preparing download from GitHub Releases…',
        runner: async (tctx) => {
            let tmpPath = null;
            try {
                tctx.updateProgress({ stage: 'Downloading', message: 'Fetching latest official release package…', progress: null });
                const downloaded = await ctx.gitReleaseService.downloadLatestReleaseAsset(ctx.paths.tempDir);
                tmpPath = downloaded.filePath;
                tctx.updateProgress({ stage: 'Verifying checksum', message: `Inspecting ${downloaded.selectedAsset.name}…`, progress: null });
                const staged = await ctx.updateEngine.inspectAndStagePackage(downloaded.filePath, downloaded.selectedAsset.name);
                tctx.updateProgress({ stage: 'Validating compatibility', message: `Checking plugin compatibility for v${staged.manifest.version}…`, progress: null });
                const pluginCompat = checkCmsCompatibility(ctx.pluginPackages, staged.manifest.version);
                if (!pluginCompat.compatible) {
                    staged.compatibility.compatible = false;
                    for (const p of pluginCompat.incompatible) {
                        staged.compatibility.reasons.push(`Incompatible active plugin: ${p.pluginId}@${p.version} (${p.reason})`);
                    }
                }
                await ctx.audit.log({
                    eventType: 'release.asset_verified',
                    actorEmail,
                    ipAddress: ipAddress || '127.0.0.1',
                    summary: `Selected & verified GitHub Release asset ${downloaded.selectedAsset.name} (${downloaded.tagName}, ${downloaded.totalAssets} assets)`,
                    metadata: {
                        tagName: downloaded.tagName,
                        version: staged.manifest.version,
                        selectedAsset: downloaded.selectedAsset.name,
                        stagedId: staged.stagedId,
                        signatureValid: staged.signature.valid,
                    },
                });
                return {
                    stage: 'Ready to install',
                    message: `Verified ${downloaded.selectedAsset.name} (v${staged.manifest.version}) and staged for installation.`,
                    stagedId: staged.stagedId,
                    version: staged.manifest.version,
                };
            }
            finally {
                if (tmpPath && fs.existsSync(tmpPath)) {
                    try {
                        fs.unlinkSync(tmpPath);
                    }
                    catch { }
                }
            }
        },
    });
    ctx.backgroundTasks.registerRetryHandler('backup.create', (task) => {
        const allowedCategories = new Set(['database', 'config', 'media', 'plugins', 'complete']);
        const rawCat = String(task.meta?.category || 'complete');
        const cat = allowedCategories.has(rawCat) ? rawCat : 'complete';
        const encrypt = Boolean(task.meta?.encrypt);
        runBackupTask(cat, encrypt, task.actorEmail, undefined, task.tenantId);
    });
    ctx.backgroundTasks.registerRetryHandler('update.check', (task) => {
        runCheckUpdatesTask(task.actorEmail, undefined, task.tenantId);
    });
    ctx.backgroundTasks.registerRetryHandler('update.download_asset', (task) => {
        runDownloadAssetTask(task.actorEmail, undefined, task.tenantId);
    });
    // Bounded display-only metadata cache for GET /updates (never used for activation/verification/rollback).
    // Automatically invalidated on any mutating request to /updates/* or after 2s TTL.
    const DISPLAY_META_TTL_MS = 2000;
    let cachedDisplayMeta = null;
    app.addHook('onResponse', async (req) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            cachedDisplayMeta = null;
        }
    });
    app.get('/updates', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        const cfg = ctx.configStore.get();
        const nowMs = Date.now();
        // Always read authoritative pointer, gitState, gitBuild & autoPolicy fresh so external file changes never show stale update state.
        const activePointer = ctx.releaseManager.getPointer();
        const gitState = ctx.gitReleaseService.getState();
        const gitBuild = ctx.gitReleaseService.getCurrentBuildInfo();
        const autoPolicy = ctx.gitReleaseService.getPolicy();
        const cacheKey = `${activePointer?.activeVersion || ''}|${activePointer?.activatedAt || ''}|${gitState.lastCheckAt || ''}|${gitState.pendingReleaseId || ''}|${gitBuild.commitSha || ''}|${gitBuild.buildInfoStatus || ''}|${autoPolicy.autoCheckIntervalHours}|${autoPolicy.nextAutoCheckAt || ''}`;
        const useCache = cachedDisplayMeta !== null && nowMs < cachedDisplayMeta.expiresAt && cachedDisplayMeta.cacheKey === cacheKey;
        const [history, backups, latestJob, enterprise, pendingMigrations] = await Promise.all([
            ctx.updateEngine.getHistory(30),
            ctx.backupService.listBackups(20),
            ctx.updateEngine.getLatestJob(),
            buildEnterpriseViewData(req, ctx),
            useCache
                ? Promise.resolve(cachedDisplayMeta.pendingMigrations)
                : ctx.gitReleaseService.inspectPendingMigrationsReadOnly().catch(() => ({
                    pendingCount: 0,
                    additiveCount: 0,
                    riskyCount: 0,
                    migrations: [],
                })),
        ]);
        let meta = useCache ? cachedDisplayMeta : null;
        if (!meta) {
            meta = {
                cacheKey,
                expiresAt: nowMs + DISPLAY_META_TTL_MS,
                pendingMigrations,
                stagedPackages: ctx.updateEngine.listStagedPackages(),
                trustedKeys: loadTrustedPublicKeys(ctx.paths.appRoot, [], ctx.paths.configDir),
                trustSummary: ctx.updateTrustStore.getStatusSummary(),
                activePointer,
                gitState,
                gitBuild,
                gitAuth: ctx.gitReleaseService.getAuthConfig(),
                autoPolicy,
                releaseRegistry: ctx.releaseManager.listRegistry(),
            };
            cachedDisplayMeta = meta;
        }
        const { stagedPackages, trustedKeys, trustSummary, gitAuth, releaseRegistry, } = meta;
        const latestLogs = latestJob ? await ctx.updateEngine.getJobLogs(latestJob.job_id) : [];
        const installed = new Set([gitBuild.commitSha, ...releaseRegistry
                .filter(item => item.status === 'active')
                .map(item => item.productionCommitSha)]);
        const head = gitState.availableCommitSha;
        const candidates = head && gitState.lastCheckStatus === 'update_available' && !installed.has(head)
            ? (gitState.incoming?.[0]?.sha === head ? gitState.incoming : [{
                    sha: head, version: gitState.availableVersion, source: gitState.availableSourceCommitSha,
                    date: gitState.availableBuildTimestamp, summary: 'Production build',
                }]) : [];
        // Use actual running compiled CMS_VERSION as the single primary version source of truth
        const installedVersion = semver.valid(CMS_VERSION) || '1.0.0';
        const rawIncoming = candidates.filter(item => !installed.has(item.sha));
        // Separate same-version repair builds from normal semver upgrades; exclude older/equal versions
        let sameVersionRepairBuild = null;
        const seenVersions = new Set();
        const distinctDesc = [];
        for (const item of rawIncoming) {
            const candVer = semver.valid(item.version);
            if (!candVer)
                continue;
            if (semver.lt(candVer, installedVersion))
                continue; // Exclude older versions
            if (semver.eq(candVer, installedVersion)) {
                if (!sameVersionRepairBuild && item.sha === head) {
                    sameVersionRepairBuild = item;
                }
                continue; // Exclude currently installed version from normal upgrades
            }
            if (seenVersions.has(candVer))
                continue; // Deduplicate duplicate builds of same version
            seenVersions.add(candVer);
            distinctDesc.push(item);
        }
        const incomingBuilds = distinctDesc
            .slice()
            .reverse()
            .map((item, idx, arr) => {
            const staged = releaseRegistry.find(r => r.productionCommitSha === item.sha && r.status === 'staged');
            const meta = getStructuredReleaseMetadata(item.version, {
                appRoot: ctx.paths.appRoot,
                releasesRoot: ctx.paths.releasesRoot,
                published: gitState.incoming?.find(entry => entry.sha === item.sha)?.metadata,
                date: item.date,
                fallbackNotes: staged?.releaseNotes || item.summary,
                migrationRequired: pendingMigrations.pendingCount > 0 ? true : undefined,
            });
            const compat = isReleaseCompatibleWithInstalled(meta, installedVersion);
            return {
                ...item,
                staged,
                meta,
                compat,
                isLatest: idx === arr.length - 1,
            };
        });
        const canDirectCumulativeUpgrade = incomingBuilds.length === 1
            ? incomingBuilds[0].compat.compatible
            : incomingBuilds.length > 1 &&
                incomingBuilds.every((b) => b.compat.compatible && b.meta.cumulativeUpgradeSupported && !b.meta.requiresSequentialFrom?.length);
        const latestAvailableVersion = incomingBuilds.length > 0
            ? incomingBuilds[incomingBuilds.length - 1].version || installedVersion
            : installedVersion;
        const effectiveCheckStatus = gitState.lastCheckStatus === 'error'
            ? 'error'
            : incomingBuilds.length > 0
                ? 'update_available'
                : gitState.lastCheckStatus === 'update_available' || gitState.lastCheckStatus === 'up_to_date'
                    ? 'up_to_date'
                    : 'never';
        const updateStatusText = effectiveCheckStatus === 'error'
            ? 'Unable to check for updates. Please try again.'
            : incomingBuilds.length === 1
                ? '1 update is available.'
                : incomingBuilds.length > 1
                    ? `${incomingBuilds.length} updates are available.`
                    : effectiveCheckStatus === 'up_to_date'
                        ? 'Your BasketHunt CMS is up to date.'
                        : 'Ready to check for updates.';
        // Map real backend execution state to 10 progress stages
        const STAGE_DEFS = [
            { key: 'checking', label: '1. Checking for updates' },
            { key: 'downloading', label: '2. Downloading update' },
            { key: 'verifying', label: '3. Verifying update' },
            { key: 'compatibility', label: '4. Checking system compatibility' },
            { key: 'backup', label: '5. Creating backup' },
            { key: 'installing', label: '6. Installing update' },
            { key: 'database', label: '7. Updating database' },
            { key: 'restarting', label: '8. Restarting CMS' },
            { key: 'health', label: '9. Verifying system health' },
            { key: 'completed', label: '10. Update completed' },
        ];
        const stageAliases = {
            fetching_remote_commit: 'checking',
            checking: 'checking',
            downloading_archive: 'downloading',
            extracting_archive: 'downloading',
            downloading: 'downloading',
            extracting: 'downloading',
            validating_metadata: 'verifying',
            validating: 'verifying',
            verifying: 'verifying',
            installing_prod_dependencies: 'compatibility',
            running_startup_preflight: 'compatibility',
            installing_deps: 'compatibility',
            compatibility: 'compatibility',
            preparing_migrations: 'compatibility',
            creating_backup: 'backup',
            backup: 'backup',
            ready_for_activation: 'ready_for_activation',
            staged: 'ready_for_activation',
            activating: 'installing',
            installing: 'installing',
            database: 'database',
            restarting: 'restarting',
            verifying_health: 'health',
            health: 'health',
            activated: 'completed',
            completed: 'completed',
            failed: 'failed',
            rolled_back: 'rolled_back',
        };
        const actState = queue.read();
        const rawCurrentStage = actState?.status === 'running'
            ? 'installing'
            : gitState.downloadStage && gitState.downloadStage !== 'idle'
                ? gitState.downloadStage
                : '';
        const mappedCurrent = stageAliases[rawCurrentStage] || '';
        const isActiveNonTerminalStage = Boolean(mappedCurrent &&
            mappedCurrent !== 'completed' &&
            mappedCurrent !== 'failed' &&
            mappedCurrent !== 'rolled_back');
        const mappedFailed = stageAliases[gitState.failedStage || ''] ||
            (mappedCurrent === 'failed' || actState?.status === 'failed' ? 'downloading' : '');
        const mappedLastOk = stageAliases[gitState.lastSuccessfulStage || ''] || '';
        const isHealthyRunning = !ctx.updateEngine.isUpdateLocked() &&
            !ctx.maintenance.getState()?.active &&
            pendingMigrations.pendingCount === 0;
        const hasValidBuildMeta = Boolean(gitBuild?.buildInfoValid &&
            gitBuild.provenance === 'build_info' &&
            gitBuild.version === CMS_VERSION &&
            gitBuild.buildInfoSourceCommitSha);
        const hasValidActivePointer = Boolean(activePointer?.activeVersion && activePointer.productionCommitSha);
        const activeRegEntry = activePointer?.activeVersion
            ? releaseRegistry.find((r) => r.releaseId === activePointer.activeVersion) || null
            : null;
        const sourceCommitConsistent = Boolean(hasValidBuildMeta &&
            (!gitBuild.pointerSourceCommitSha ||
                gitBuild.buildInfoSourceCommitSha === gitBuild.pointerSourceCommitSha) &&
            (!activeRegEntry?.sourceCommitSha ||
                gitBuild.buildInfoSourceCommitSha === activeRegEntry.sourceCommitSha));
        const productionCommitConsistent = Boolean(hasValidActivePointer &&
            (!activeRegEntry?.productionCommitSha ||
                activePointer.productionCommitSha === activeRegEntry.productionCommitSha) &&
            (actState?.status !== 'completed' ||
                (activePointer.activeVersion === actState.release &&
                    activePointer.productionCommitSha === actState.commit)));
        const releaseVersionConsistent = Boolean(hasValidActivePointer &&
            (activePointer.activeVersion === CMS_VERSION ||
                activePointer.activeVersion.startsWith(`${CMS_VERSION}-`)));
        const matchesIntendedRelease = hasValidBuildMeta &&
            hasValidActivePointer &&
            sourceCommitConsistent &&
            productionCommitConsistent &&
            releaseVersionConsistent;
        const isVerifiedComplete = !mappedFailed &&
            !isActiveNonTerminalStage &&
            mappedCurrent !== 'rolled_back' &&
            (mappedCurrent === 'completed' || actState?.status === 'completed') &&
            isHealthyRunning &&
            matchesIntendedRelease;
        const verificationPending = Boolean(!mappedFailed &&
            !isActiveNonTerminalStage &&
            mappedCurrent !== 'rolled_back' &&
            (mappedCurrent === 'completed' || actState?.status === 'completed') &&
            !isVerifiedComplete);
        const verificationDiagnostics = [];
        if (verificationPending) {
            if (!hasValidBuildMeta) {
                verificationDiagnostics.push(`Build metadata status=${gitBuild?.buildInfoStatus || 'missing'} provenance=${gitBuild?.provenance || 'fallback_config'} version=${gitBuild?.version || 'unknown'} (expected v${CMS_VERSION}).`);
            }
            if (!hasValidActivePointer) {
                verificationDiagnostics.push('Active release pointer is missing or lacks productionCommitSha.');
            }
            else if (!releaseVersionConsistent) {
                verificationDiagnostics.push(`Active release (${activePointer.activeVersion}) does not match running v${CMS_VERSION}.`);
            }
            if (!productionCommitConsistent) {
                verificationDiagnostics.push(`Production commit mismatch (pointer=${String(activePointer?.productionCommitSha || 'none').slice(0, 8)}, activated=${String(actState?.commit || 'none').slice(0, 8)}).`);
            }
            if (!sourceCommitConsistent) {
                verificationDiagnostics.push(`Source commit mismatch (buildInfo=${String(gitBuild?.buildInfoSourceCommitSha || 'none').slice(0, 8)}, pointer=${String(gitBuild?.pointerSourceCommitSha || 'none').slice(0, 8)}).`);
            }
            if (pendingMigrations.pendingCount > 0) {
                verificationDiagnostics.push(`${pendingMigrations.pendingCount} database migration(s) still pending.`);
            }
            if (ctx.updateEngine.isUpdateLocked() || ctx.maintenance.getState()?.active) {
                verificationDiagnostics.push('Update lock or maintenance mode is still active.');
            }
            ctx.gitReleaseService.appendDeployLog('warn', 'Update verification pending', {
                diagnostics: verificationDiagnostics,
            });
        }
        const verificationFailureReason = verificationDiagnostics.join(' ');
        const currentIdx = isVerifiedComplete
            ? STAGE_DEFS.length - 1
            : STAGE_DEFS.findIndex((s) => s.key === (mappedFailed || mappedCurrent));
        const lastOkIdx = STAGE_DEFS.findIndex((s) => s.key === mappedLastOk);
        // Auto-hide the progress panel once installation is verified complete or rolled back;
        // keep visible for active, staged, or failed states (and never let an older completed activation hide a newly running update)
        const showProgressTracker = Boolean(!isVerifiedComplete &&
            mappedCurrent !== 'rolled_back' &&
            (isActiveNonTerminalStage ||
                Boolean(mappedFailed) ||
                actState?.status === 'running'));
        const progressStages = STAGE_DEFS.map((s, idx) => {
            let status = 'pending';
            if (mappedFailed && s.key === mappedFailed) {
                status = 'failed';
            }
            else if (isVerifiedComplete) {
                status = s.key === 'database' && pendingMigrations.pendingCount === 0 ? 'skipped' : 'completed';
            }
            else if (mappedCurrent === 'ready_for_activation') {
                status = idx <= 4 ? 'completed' : 'pending';
            }
            else if (currentIdx >= 0) {
                if (idx < currentIdx) {
                    status = s.key === 'database' && pendingMigrations.pendingCount === 0 ? 'skipped' : 'completed';
                }
                else if (idx === currentIdx) {
                    status = mappedFailed ? 'failed' : 'current';
                }
            }
            else if (lastOkIdx >= 0 && idx <= lastOkIdx) {
                status = 'completed';
            }
            return { ...s, status };
        });
        const displayProgressPercent = mappedCurrent === 'ready_for_activation'
            ? Math.min(50, gitState.downloadProgress || 50)
            : isVerifiedComplete
                ? 100
                : gitState.downloadProgress;
        const deployLogs = ctx.gitReleaseService.readDeployLogs(40);
        const enrichedRegistry = releaseRegistry
            .filter(r => r.status !== 'staged' || !installed.has(r.productionCommitSha))
            .map(r => ({
            ...r,
            meta: getStructuredReleaseMetadata(r.version, {
                appRoot: ctx.paths.appRoot,
                releasesRoot: ctx.paths.releasesRoot,
                date: r.activatedAt || r.downloadedAt,
                fallbackNotes: r.releaseNotes,
            }),
        }));
        const enrichedHistory = history.map((h) => ({
            ...h,
            meta: getStructuredReleaseMetadata(h.to_version, {
                appRoot: ctx.paths.appRoot,
                releasesRoot: ctx.paths.releasesRoot,
                date: h.completed_at,
                fallbackNotes: h.summary,
            }),
        }));
        const verifiedRunningAfterActivate = isVerifiedComplete;
        const targetCompatVersion = incomingBuilds.length > 0 && semver.valid(incomingBuilds[incomingBuilds.length - 1].version)
            ? String(incomingBuilds[incomingBuilds.length - 1].version)
            : installedVersion;
        const pluginCompatibility = checkCmsCompatibility(ctx.pluginPackages, targetCompatVersion);
        const query = req.query;
        return reply.view('updates/index.njk', {
            title: `Update Center · ${PRODUCT_NAME}`,
            activeNav: 'updates',
            installedVersion,
            pluginCompatibility,
            session,
            ...enterprise,
            csrfToken: session.csrfToken,
            siteName: cfg.siteName,
            timezone: cfg.timezone,
            activePointer,
            availableReleases: ctx.releaseManager.listAvailableReleases(),
            stagedPackages: stagedPackages.map((p) => ({
                ...p,
                sizeFormatted: formatBytes(p.sizeBytes),
            })),
            trustedKeys: trustedKeys.map((k) => ({ source: k.source, keyId: k.keyId, name: k.name })),
            trustSummary,
            gitState,
            effectiveCheckStatus,
            activation: actState,
            gitBuild,
            gitAuth,
            autoPolicy,
            incomingBuilds,
            sameVersionRepairBuild,
            canDirectCumulativeUpgrade,
            latestAvailableVersion,
            updateStatusText,
            progressStages,
            showProgressTracker,
            displayProgressPercent,
            isVerifiedComplete,
            verificationPending,
            verificationFailureReason,
            releaseRegistry: enrichedRegistry,
            deployLogs,
            pendingMigrations,
            history: enrichedHistory,
            backups: backups.map((b) => {
                let meta = {};
                try {
                    meta = JSON.parse(b.metadata_json || '{}');
                }
                catch { }
                return {
                    ...b,
                    sizeFormatted: formatBytes(Number(b.size_bytes)),
                    category: String(meta.category || 'complete'),
                    encrypted: Boolean(meta.encrypted),
                    isProtected: Boolean(meta.isProtected),
                };
            }),
            backupStorage: await (async () => {
                const u = await ctx.backupService.getStorageUsage();
                return {
                    ...u,
                    totalFormatted: formatBytes(u.totalBytes),
                    freeFormatted: u.freeBytes >= 0 ? formatBytes(u.freeBytes) : 'Unknown',
                };
            })(),
            backupSchedule: ctx.backupService.getBackupSchedule(),
            latestJob,
            latestLogs,
            isLocked: ctx.updateEngine.isUpdateLocked(),
            maintenance: ctx.maintenance.getState(),
            assetDiagnostics: (() => {
                const fp = getBuildFingerprint(ctx.paths);
                const sums = getReleaseAssetChecksums(ctx.paths);
                return {
                    buildFingerprint: fp,
                    assetBaseUrl: `/cms-assets/${encodeURIComponent(fp)}`,
                    cssHash: sums['css/baskethunt.css'] || '—',
                    jsHash: sums['js/cms.js'] || '—',
                    releaseDir: ctx.paths.releaseDir || ctx.paths.appRoot,
                };
            })(),
            maxUploadLabel: formatBytes(MAX_UPLOAD_SIZE_BYTES),
            notice: query.status === 'backup_created'
                ? 'Verified backup created successfully.'
                : query.status === 'staged_removed'
                    ? 'Staged update package removed.'
                    : query.status === 'rollback_done'
                        ? 'BasketHunt CMS rollback completed and health checks passed.'
                        : query.status === 'git_checked'
                            ? updateStatusText
                            : query.status === 'git_downloaded'
                                ? 'Update downloaded and verified.'
                                : query.status === 'release_asset_verified'
                                    ? 'Signed GitHub release ZIP selected, downloaded, and verified.'
                                    : query.status === 'git_activated'
                                        ? verifiedRunningAfterActivate
                                            ? `BasketHunt CMS has been successfully updated to v${CMS_VERSION}.`
                                            : actState?.status === 'failed' ? 'Update failed. Check diagnostic logs.'
                                                : actState && ['queued', 'running', 'restarting'].includes(actState.status)
                                                    ? 'Update activation is in progress. Restarting BasketHunt CMS…'
                                                    : null
                                        : query.status === 'git_auth_saved'
                                            ? 'Update connection settings saved securely.'
                                            : query.status === 'auto_policy_saved'
                                                ? 'Automatic update policy updated.'
                                                : query.status === 'git_scheduled'
                                                    ? 'Update installation scheduled.'
                                                    : query.status === 'git_schedule_cancelled'
                                                        ? 'Scheduled update installation cancelled.'
                                                        : null,
            error: query.error || null,
        });
    });
    // Streaming ZIP upload & cryptographic validation
    app.post('/updates/upload', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        // Verify CSRF token from header (multipart fields are streamed after header check)
        const headerCsrf = req.headers['x-csrf-token'];
        const queryCsrf = req.query._csrf;
        const candidateCsrf = typeof headerCsrf === 'string' ? headerCsrf : queryCsrf;
        if (!verifyCsrfToken(session.csrfToken, candidateCsrf)) {
            return reply.code(403).view('updates/partials/package-error.njk', {
                error: 'Invalid or missing security token (CSRF). Please refresh and try again.',
            });
        }
        const tempUploadPath = resolveConfinedPath(ctx.paths.tempDir, `upload_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.zip`);
        try {
            const part = await req.file({ limits: { fileSize: MAX_UPLOAD_SIZE_BYTES, files: 1 } });
            if (!part) {
                return reply.code(400).view('updates/partials/package-error.njk', {
                    error: 'Please select a BasketHunt CMS update .zip package to upload.',
                });
            }
            const origName = path.basename(part.filename || 'update.zip');
            if (!origName.toLowerCase().endsWith('.zip')) {
                part.file.resume();
                return reply.code(400).view('updates/partials/package-error.njk', {
                    error: 'Only .zip update packages are accepted.',
                });
            }
            fs.mkdirSync(ctx.paths.tempDir, { recursive: true, mode: 0o750 });
            await pipeline(part.file, fs.createWriteStream(tempUploadPath, { mode: 0o600 }));
            if (part.file.truncated) {
                throw new Error(`Uploaded file exceeds maximum allowed size of ${formatBytes(MAX_UPLOAD_SIZE_BYTES)}.`);
            }
            const staged = await ctx.updateEngine.inspectAndStagePackage(tempUploadPath, origName);
            const pluginCompat = checkCmsCompatibility(ctx.pluginPackages, staged.manifest.version);
            if (!pluginCompat.compatible) {
                staged.compatibility.compatible = false;
                for (const p of pluginCompat.incompatible) {
                    staged.compatibility.reasons.push(`Incompatible active plugin: ${p.pluginId}@${p.version} (${p.reason})`);
                }
            }
            await ctx.audit.log({
                eventType: 'update.package_staged',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Uploaded and verified package ${origName} (v${staged.manifest.version})`,
                metadata: {
                    stagedId: staged.stagedId,
                    version: staged.manifest.version,
                    keySource: staged.signature.keySource,
                    compatible: staged.compatibility.compatible,
                },
            });
            return reply.view('updates/partials/staged-package.njk', {
                pkg: { ...staged, sizeFormatted: formatBytes(staged.sizeBytes) },
                csrfToken: session.csrfToken,
            });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Package verification failed.';
            ctx.logger.warn('updater', 'Rejected uploaded update package', { error: msg });
            await ctx.audit.log({
                eventType: 'update.package_rejected',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Rejected invalid update package: ${msg}`.slice(0, 250),
            });
            return reply.code(400).view('updates/partials/package-error.njk', {
                error: msg,
            });
        }
        finally {
            try {
                if (fs.existsSync(tempUploadPath))
                    fs.unlinkSync(tempUploadPath);
            }
            catch {
                // Non-fatal
            }
        }
    });
    // Remove a staged package
    app.post('/updates/staged/:stagedId/remove', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { stagedId } = req.params;
        try {
            ctx.updateEngine.clearStagedPackage(stagedId);
            return reply.redirect('/super-admin/updates?status=staged_removed');
        }
        catch (err) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Failed to remove package.'));
        }
    });
    // Start update installation (requires password reauthentication + explicit confirmation)
    app.post('/updates/install', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const stagedId = String(body.staged_id || '').trim();
        const confirmPassword = String(body.confirm_password || '');
        const confirmed = body.confirm_install === 'yes' || body.confirm_install === 'on' || body.confirm_install === 'true';
        if (!confirmed) {
            return reply.code(400).view('updates/partials/package-error.njk', {
                error: 'Please check the confirmation box before starting installation.',
            });
        }
        // Require fresh password reauthentication for sensitive update execution
        const db = ctx.dbManager.get();
        const adminRes = await db.query(`SELECT password_hash FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]);
        const pwdOk = adminRes.rows[0] ? await verifyPassword(confirmPassword, adminRes.rows[0].password_hash) : false;
        if (!pwdOk) {
            await ctx.audit.log({
                eventType: 'update.reauth_failed',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: 'Failed password reauthentication for CMS update installation',
            });
            return reply.code(403).view('updates/partials/package-error.njk', {
                error: 'Password verification failed. Re-enter your current Super Admin password to install updates.',
            });
        }
        await ctx.sessions.markReauthVerified(session.idHash);
        try {
            const stagedCheck = ctx.updateEngine.getStagedPackage(stagedId);
            if (stagedCheck) {
                const pluginCompat = checkCmsCompatibility(ctx.pluginPackages, stagedCheck.manifest.version);
                if (!pluginCompat.compatible && body.override_plugin_compat !== 'yes') {
                    const names = pluginCompat.incompatible.map((p) => `${p.pluginId}@${p.version} (${p.reason})`).join('; ');
                    return reply.code(400).view('updates/partials/package-error.njk', {
                        error: `Update blocked by incompatible active plugin(s): ${names}. Update or deactivate them first.`,
                    });
                }
            }
            const jobId = await ctx.updateEngine.startUpdateJob(stagedId, session.email);
            const job = await ctx.updateEngine.getJob(jobId);
            const logs = await ctx.updateEngine.getJobLogs(jobId);
            return reply.view('updates/partials/job-progress.njk', {
                job,
                logs,
                cmsVersion: ctx.configStore.getCurrentVersion(),
            });
        }
        catch (err) {
            return reply.code(400).view('updates/partials/package-error.njk', {
                error: err instanceof Error ? err.message : 'Unable to start update job.',
            });
        }
    });
    // Live HTMX progress polling endpoint (survives refreshes and restarts)
    app.get('/updates/jobs/:jobId/status', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const { jobId } = req.params;
        const job = await ctx.updateEngine.getJob(jobId);
        if (!job) {
            return reply.code(404).send('<div class="bh-alert bh-alert-error">Update job not found.</div>');
        }
        const logs = await ctx.updateEngine.getJobLogs(jobId);
        return reply.view('updates/partials/job-progress.njk', {
            job,
            logs,
            cmsVersion: ctx.configStore.getCurrentVersion(),
        });
    });
    // Manual backup creation (supports category & optional AES-256-GCM encryption)
    app.post('/updates/backups/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const allowedCategories = new Set(['database', 'config', 'media', 'plugins', 'complete']);
        const rawCat = String(body.category || 'complete');
        const category = allowedCategories.has(rawCat) ? rawCat : 'complete';
        const encrypt = body.encrypt === 'true' || body.encrypt === '1' || body.encrypt === 'on';
        const isAsync = String(req.headers['x-bh-async'] || '') === '1';
        if (isAsync) {
            const { task, deduplicated } = runBackupTask(category, encrypt, session.email, getClientIp(req), null);
            return reply.code(202).send({ ok: true, accepted: true, deduplicated, task });
        }
        try {
            const backup = await ctx.backupService.createBackup({
                version: ctx.configStore.getCurrentVersion(),
                triggerType: 'manual',
                category,
                encrypt,
                createdBy: session.email,
            });
            await ctx.audit.log({
                eventType: 'backup.created',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Created ${category}${encrypt ? ' encrypted' : ''} backup ${backup.backup_id} (v${backup.version})`,
            });
            return reply.redirect('/super-admin/updates?status=backup_created');
        }
        catch (err) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Backup creation failed.'));
        }
    });
    // Configure scheduled backups (persistent, no external cron required)
    app.post('/updates/backups/schedule', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const enabled = body.enabled === 'true' || body.enabled === '1' || body.enabled === 'on';
        const frequency = (['hourly', 'daily', 'weekly'].includes(body.frequency || '') ? body.frequency : 'daily');
        const category = (['database', 'config', 'media', 'plugins', 'complete'].includes(body.category || '') ? body.category : 'complete');
        const encrypt = body.encrypt === 'true' || body.encrypt === '1' || body.encrypt === 'on';
        const keepCount = Number(body.keep_count || 7);
        const saved = ctx.backupService.saveBackupSchedule({ enabled, frequency, category, encrypt, keepCount });
        await ctx.audit.log({
            eventType: 'backup.schedule_updated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Backup schedule ${saved.enabled ? 'enabled' : 'disabled'} (${saved.frequency}, ${saved.category}, keep ${saved.keepCount})`,
        });
        return reply.redirect('/super-admin/updates?status=backup_updated');
    });
    // Trigger due scheduled backup (executes real scheduled backup + retention pruning)
    app.post('/updates/backups/schedule/run-due', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const res = await ctx.backupService.runScheduledBackupIfDue(ctx.configStore.getCurrentVersion());
        if (res.ran && res.backupId) {
            await ctx.audit.log({
                eventType: 'backup.scheduled_executed',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Executed scheduled backup ${res.backupId} and applied retention pruning`,
            });
        }
        return reply.send({ ok: true, ...res });
    });
    // Verify backup archive integrity (SHA-256 + internal manifest)
    app.post('/updates/backups/:backupId/verify', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { backupId } = req.params;
        const result = await ctx.backupService.verifyBackupById(backupId);
        await ctx.audit.log({
            eventType: result.ok ? 'backup.verified' : 'backup.verification_failed',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: result.ok ? `Verified backup ${backupId}` : `Backup ${backupId} verification failed: ${result.error}`,
        });
        if ((req.headers.accept || '').includes('application/json')) {
            return reply.code(result.ok ? 200 : 400).send(result);
        }
        return reply.redirect(result.ok
            ? '/super-admin/updates?status=backup_verified'
            : '/super-admin/updates?error=' + encodeURIComponent(result.error || 'Backup verification failed.'));
    });
    // Protected backup download (never exposes public file path)
    app.get('/updates/backups/:backupId/download', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const { backupId } = req.params;
        const record = await ctx.backupService.getBackupById(backupId);
        if (!record)
            return reply.code(404).send({ ok: false, error: 'Backup not found.' });
        const filePath = ctx.backupService.getBackupFilePath(record);
        if (!fs.existsSync(filePath))
            return reply.code(404).send({ ok: false, error: 'Backup archive missing on disk.' });
        return reply
            .header('Content-Type', 'application/zip')
            .header('Content-Disposition', `attachment; filename="${path.basename(record.file_path)}"`)
            .header('Cache-Control', 'private, no-store')
            .send(fs.createReadStream(filePath));
    });
    // Toggle backup protection / pin flag
    app.post('/updates/backups/:backupId/protect', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { backupId } = req.params;
        const body = (req.body || {});
        const isProtected = body.protected === 'true' || body.protected === '1' || body.protected === 'on';
        const updated = await ctx.backupService.setBackupProtected(backupId, isProtected);
        if (!updated)
            return reply.code(404).send({ ok: false, error: 'Backup not found.' });
        await ctx.audit.log({
            eventType: isProtected ? 'backup.protected' : 'backup.unprotected',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `${isProtected ? 'Pinned' : 'Unpinned'} backup ${backupId}`,
        });
        return reply.redirect('/super-admin/updates?status=backup_updated');
    });
    // Delete backup (blocks protected or sole remaining backup)
    app.post('/updates/backups/:backupId/delete', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { backupId } = req.params;
        try {
            await ctx.backupService.deleteBackup(backupId);
            await ctx.audit.log({
                eventType: 'backup.deleted',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Deleted backup ${backupId}`,
            });
            return reply.redirect('/super-admin/updates?status=backup_deleted');
        }
        catch (err) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to delete backup.'));
        }
    });
    // Restore backup with mandatory password reauthentication & pre-restore safety backup
    app.post('/updates/backups/:backupId/restore', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { backupId } = req.params;
        const body = (req.body || {});
        const confirmPassword = String(body.confirm_password || '');
        const db = ctx.dbManager.get();
        const adminRes = await db.query(`SELECT password_hash FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]);
        const pwdOk = adminRes.rows[0] ? await verifyPassword(confirmPassword, adminRes.rows[0].password_hash) : false;
        if (!pwdOk) {
            return reply.code(403).send({ ok: false, error: 'Password verification failed. Restoration aborted.' });
        }
        try {
            const check = await ctx.backupService.verifyBackupById(backupId);
            if (!check.ok)
                throw new Error(check.error || 'Backup integrity verification failed.');
            await ctx.backupService.createBackup({
                version: ctx.configStore.getCurrentVersion(),
                triggerType: 'pre-rollback',
                category: 'complete',
                createdBy: session.email,
            });
            await ctx.backupService.restoreBackup(backupId, { preserveSessions: true, restoreConfig: true });
            await ctx.audit.log({
                eventType: 'backup.restored',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Restored backup ${backupId} (pre-restore safety backup created)`,
            });
            return reply.redirect('/super-admin/updates?status=backup_restored');
        }
        catch (err) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Backup restoration failed.'));
        }
    });
    // Real streaming backup/restore operation progress
    app.get('/updates/backups/progress', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:view')))
            return;
        const progress = ctx.backupService.getOperationProgress();
        return reply.send({ ok: true, progress });
    });
    // Controlled rollback (requires password reauthentication)
    app.post('/updates/backups/recover-restore', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const strategy = body.strategy === 'resume_source' ? 'resume_source' : 'rollback_to_safety';
        try {
            const recovered = await ctx.backupService.recoverInterruptedRestore({
                strategy,
                preserveSessions: true,
                preserveBackups: true,
                restoreConfig: true,
            });
            ctx.maintenance.disable();
            await ctx.audit.log({
                eventType: 'backup.restore_recovered',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Recovered interrupted restoration (${recovered.opId}) via ${recovered.strategy} using ${recovered.restoredBackupId} (${recovered.restoredTables.length} tables, ${recovered.durationMs}ms)`,
            });
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.send({ ok: true, recovered });
            }
            return reply.redirect('/super-admin/updates?status=restore_recovered');
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to recover interrupted restoration.';
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.code(400).send({ ok: false, error: msg });
            }
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(msg));
        }
    });
    app.post('/updates/rollback', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const backupId = String(body.backup_id || '').trim();
        const confirmPassword = String(body.confirm_password || '');
        const db = ctx.dbManager.get();
        const adminRes = await db.query(`SELECT password_hash FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]);
        const pwdOk = adminRes.rows[0] ? await verifyPassword(confirmPassword, adminRes.rows[0].password_hash) : false;
        if (!pwdOk) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent('Password verification failed. Rollback aborted.'));
        }
        try {
            await ctx.updateEngine.rollbackToBackup(backupId, session.email);
            return reply.redirect('/super-admin/updates?status=rollback_done');
        }
        catch (err) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Rollback failed.'));
        }
    });
    // ===== GitHub Production Branch Release Pipeline =====
    app.post('/updates/git/check', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const isAsync = String(req.headers['x-bh-async'] || '') === '1';
        if (isAsync) {
            const { task, deduplicated } = runCheckUpdatesTask(session.email, getClientIp(req), null);
            return reply.code(202).send({ ok: true, accepted: true, deduplicated, task });
        }
        const state = await ctx.gitReleaseService.checkForUpdates();
        await ctx.audit.log({
            eventType: 'release.check',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Checked production branch (${state.lastCheckStatus})`,
        });
        if (String(req.headers.accept || '').includes('application/json')) {
            return reply.send({ ok: state.lastCheckStatus !== 'error', state });
        }
        if (state.lastCheckStatus === 'error') {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(state.lastError || 'Update check failed.'));
        }
        return reply.redirect('/super-admin/updates?status=git_checked');
    });
    app.post('/updates/git/download', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const requestedSha = String(body.target_sha || '').trim();
        const requestedVersion = String(body.target_version || '').replace(/^v/i, '').trim();
        try {
            const installedVersion = semver.valid(CMS_VERSION) || '1.0.0';
            const gitState = ctx.gitReleaseService.getState();
            const releaseRegistry = ctx.releaseManager.listRegistry();
            const gitBuild = ctx.gitReleaseService.getCurrentBuildInfo();
            const installed = new Set([
                gitBuild.commitSha,
                ...releaseRegistry
                    .filter((item) => item.status === 'active')
                    .map((item) => item.productionCommitSha),
            ]);
            const head = gitState.availableCommitSha;
            const candidates = head && gitState.lastCheckStatus === 'update_available' && !installed.has(head)
                ? gitState.incoming?.[0]?.sha === head
                    ? gitState.incoming
                    : [{ sha: head, version: gitState.availableVersion, source: gitState.availableSourceCommitSha, date: gitState.availableBuildTimestamp, summary: '' }]
                : [];
            const seen = new Set();
            const eligibleDesc = candidates.filter((item) => {
                if (installed.has(item.sha))
                    return false;
                const v = semver.valid(item.version);
                if (!v || semver.lte(v, installedVersion))
                    return false;
                if (seen.has(v))
                    return false;
                seen.add(v);
                return true;
            });
            const eligible = eligibleDesc.slice().reverse();
            if (!eligible.length && (requestedSha || requestedVersion)) {
                throw new Error('Selected update is no longer eligible for this installation.');
            }
            let targetSha;
            if (eligible.length > 0) {
                const chosen = requestedSha
                    ? eligible.find((e) => e.sha === requestedSha)
                    : requestedVersion
                        ? eligible.find((e) => semver.valid(e.version) === semver.valid(requestedVersion))
                        : eligible[eligible.length - 1];
                if (!chosen && (requestedSha || requestedVersion)) {
                    throw new Error('Selected update is no longer eligible for this installation.');
                }
                if (chosen && requestedVersion && semver.valid(requestedVersion) !== semver.valid(chosen.version)) {
                    throw new Error('Selected version does not match the requested release.');
                }
                if (chosen) {
                    const chosenMeta = getStructuredReleaseMetadata(chosen.version, {
                        appRoot: ctx.paths.appRoot,
                        releasesRoot: ctx.paths.releasesRoot,
                        published: gitState.incoming?.find(entry => entry.sha === chosen.sha)?.metadata,
                        date: chosen.date,
                    });
                    const compat = isReleaseCompatibleWithInstalled(chosenMeta, installedVersion);
                    if (!compat.compatible) {
                        throw new Error(compat.reason || 'Selected release is not compatible with the running CMS version.');
                    }
                    const canCumulative = eligible.length === 1 ||
                        eligible.every((b) => {
                            const m = getStructuredReleaseMetadata(b.version, { published: gitState.incoming?.find(entry => entry.sha === b.sha)?.metadata, appRoot: ctx.paths.appRoot, releasesRoot: ctx.paths.releaseDir });
                            return isReleaseCompatibleWithInstalled(m, installedVersion).compatible && m.cumulativeUpgradeSupported && !m.requiresSequentialFrom?.length;
                        });
                    if (!canCumulative && eligible[0] && chosen.sha !== eligible[0].sha) {
                        throw new Error(`Sequential upgrade required: install v${eligible[0].version} before v${chosen.version}.`);
                    }
                    targetSha = chosen.sha;
                }
            }
            const entry = await ctx.gitReleaseService.downloadAndStageUpdate({ actor: session.email, targetSha });
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.send({ ok: true, release: entry });
            }
            return reply.redirect('/super-admin/updates?status=git_downloaded');
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to download staged release.';
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.code(400).send({ ok: false, error: msg });
            }
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(msg));
        }
    });
    app.post('/updates/git/download-release-asset', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const isAsync = String(req.headers['x-bh-async'] || '') === '1';
        if (isAsync) {
            const { task, deduplicated } = runDownloadAssetTask(session.email, getClientIp(req), null);
            return reply.code(202).send({ ok: true, accepted: true, deduplicated, task });
        }
        let tempAssetPath = null;
        try {
            const downloaded = await ctx.gitReleaseService.downloadLatestReleaseAsset(ctx.paths.tempDir);
            tempAssetPath = downloaded.filePath;
            const staged = await ctx.updateEngine.inspectAndStagePackage(downloaded.filePath, downloaded.selectedAsset.name);
            const pluginCompat = checkCmsCompatibility(ctx.pluginPackages, staged.manifest.version);
            if (!pluginCompat.compatible) {
                staged.compatibility.compatible = false;
                for (const p of pluginCompat.incompatible) {
                    staged.compatibility.reasons.push(`Incompatible active plugin: ${p.pluginId}@${p.version} (${p.reason})`);
                }
            }
            await ctx.audit.log({
                eventType: 'release.asset_verified',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Selected & verified GitHub Release asset ${downloaded.selectedAsset.name} (${downloaded.tagName}, ${downloaded.totalAssets} assets)`,
                metadata: {
                    tagName: downloaded.tagName,
                    version: staged.manifest.version,
                    selectedAsset: downloaded.selectedAsset.name,
                    totalAssets: downloaded.totalAssets,
                    stagedId: staged.stagedId,
                    signatureValid: staged.signature.valid,
                    keyId: staged.signature.keyId,
                    compatible: staged.compatibility.compatible,
                },
            });
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.send({
                    ok: true,
                    tagName: downloaded.tagName,
                    selectedAsset: downloaded.selectedAsset.name,
                    totalAssets: downloaded.totalAssets,
                    staged,
                });
            }
            return reply.redirect('/super-admin/updates?status=release_asset_verified&asset=' +
                encodeURIComponent(downloaded.selectedAsset.name));
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to fetch signed GitHub release asset.';
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.code(400).send({ ok: false, error: msg });
            }
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(msg));
        }
        finally {
            if (tempAssetPath && fs.existsSync(tempAssetPath)) {
                try {
                    fs.unlinkSync(tempAssetPath);
                }
                catch {
                    // Non-fatal
                }
            }
        }
    });
    app.post('/updates/git/clear-failed', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        ctx.gitReleaseService.clearFailedStaging();
        return reply.redirect('/super-admin/updates?status=git_cleared');
    });
    app.get('/updates/git/diagnostics', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const logs = ctx.gitReleaseService.readDeployLogs(150);
        const state = ctx.gitReleaseService.getState();
        const report = [
            `BasketHunt Enterprise CMS Update Diagnostics`,
            `Running CMS version: ${CMS_VERSION}`,
            `Generated: ${new Date().toISOString()}`,
            `Stage: ${state.downloadStage || 'idle'} (${state.downloadProgress}%)`,
            `Last Successful Stage: ${state.lastSuccessfulStage || 'none'}`,
            `Failed Stage: ${state.failedStage || 'none'}`,
            `Error Code: ${state.downloadErrorCode || 'none'}`,
            `Summary: ${state.downloadError || 'none'}`,
            ``,
            `--- Technical Detail ---`,
            state.downloadErrorDetail || 'none',
            ``,
            `--- Recent Deployment Logs ---`,
            ...logs,
        ].join('\n');
        reply.header('Content-Type', 'text/plain; charset=utf-8');
        reply.header('Content-Disposition', 'attachment; filename="baskethunt-update-diagnostics.log"');
        return reply.send(report);
    });
    app.post('/updates/git/activate', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        if (session.role !== 'super_admin')
            return reply.code(403).send('Super Admin required.');
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const confirmed = body.confirm_activate === 'yes' || body.confirm_activate === 'on' || body.confirm_activate === 'true';
        if (!confirmed) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent('Confirm release activation before proceeding.'));
        }
        const db = ctx.dbManager.get();
        const adminRes = await db.query(`SELECT password_hash FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]);
        const pwdOk = adminRes.rows[0] ? await verifyPassword(String(body.confirm_password || ''), adminRes.rows[0].password_hash) : false;
        if (!pwdOk) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent('Password verification failed. Activation aborted.'));
        }
        try {
            const cancel = body.action === 'cancel';
            const time = String(body.at ?? '').trim();
            if (body.action && !['now', 'schedule', 'cancel'].includes(body.action))
                throw new Error('Invalid update action.');
            if (body.action === 'schedule' && !time)
                throw new Error('Choose a date and time.');
            const release = String(body.release_id || '').trim();
            if (!cancel && release) {
                const regEntry = ctx.releaseManager.listRegistry().find((r) => r.releaseId === release);
                if (regEntry) {
                    const instVer = semver.valid(CMS_VERSION) || '1.0.0';
                    const targetVer = semver.valid(regEntry.version);
                    if (targetVer && semver.lt(targetVer, instVer)) {
                        throw new Error(`Cannot install older version v${targetVer} over running v${instVer}. Use Rollback instead.`);
                    }
                    const regMeta = getStructuredReleaseMetadata(regEntry.version, {
                        appRoot: ctx.paths.appRoot,
                        releasesRoot: ctx.paths.releasesRoot,
                    });
                    if (targetVer && semver.gt(targetVer, instVer)) {
                        const compat = isReleaseCompatibleWithInstalled(regMeta, instVer);
                        if (!compat.compatible) {
                            throw new Error(compat.reason || 'Staged release failed compatibility verification.');
                        }
                        const pluginCompat = checkCmsCompatibility(ctx.pluginPackages, targetVer);
                        if (!pluginCompat.compatible && body.override_plugin_compat !== 'yes') {
                            const names = pluginCompat.incompatible.map((p) => `${p.pluginId}@${p.version} (${p.reason})`).join('; ');
                            throw new Error(`CMS update v${targetVer} is incompatible with installed plugin(s): ${names}`);
                        }
                    }
                }
            }
            const plan = queue.submit(release, session.adminId, session.email, body.action === 'schedule' ? time : '', body.approve_risky_migrations === 'yes', cancel);
            await ctx.audit.log({
                eventType: cancel ? 'release.cancelled' : 'release.queued', actorEmail: session.email,
                ipAddress: getClientIp(req), summary: plan ? 'Queued ' + release + ' for ' + plan.at : 'Cancelled ' + release,
            });
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.code(202).send({ ok: true, plan });
            }
            return reply.redirect('/super-admin/updates' + (!cancel && body.action !== 'schedule' ? '?status=git_activated' : ''));
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Release activation failed.';
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.code(400).send({ ok: false, error: msg });
            }
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(msg));
        }
    });
    app.post('/updates/git/rollback', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const db = ctx.dbManager.get();
        const adminRes = await db.query(`SELECT password_hash FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]);
        const pwdOk = adminRes.rows[0] ? await verifyPassword(String(body.confirm_password || ''), adminRes.rows[0].password_hash) : false;
        if (!pwdOk) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent('Password verification failed. Rollback aborted.'));
        }
        try {
            const pointer = await ctx.gitReleaseService.rollbackRelease({
                targetReleaseId: body.release_id ? String(body.release_id).trim() : undefined,
                actor: session.email,
            });
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.send({ ok: true, pointer });
            }
            return reply.redirect('/super-admin/updates?status=rollback_done');
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Release rollback failed.';
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.code(400).send({ ok: false, error: msg });
            }
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(msg));
        }
    });
    // Save in-app GitHub authorization (PAT or generated read-only Deploy Key)
    app.post('/updates/git/auth', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const db = ctx.dbManager.get();
        const adminRes = await db.query(`SELECT password_hash FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]);
        const pwdOk = adminRes.rows[0] ? await verifyPassword(String(body.confirm_password || ''), adminRes.rows[0].password_hash) : false;
        if (!pwdOk) {
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent('Password verification failed. GitHub authorization not modified.'));
        }
        try {
            const authMethod = body.auth_method === 'deploy_key' ? 'deploy_key' : body.auth_method === 'git_remote' ? 'git_remote' : 'pat';
            const saved = ctx.gitReleaseService.saveAuthConfig({
                repository: body.repository || 'weesaalcummar/Node-CMS',
                branch: body.branch || 'production',
                authMethod,
                token: body.github_token,
                generateDeployKey: body.generate_deploy_key === 'yes',
                actor: session.email,
            });
            await ctx.audit.log({
                eventType: 'release.auth_updated',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Updated GitHub update authorization (${saved.repository}@${saved.branch}, method=${saved.authMethod})`,
            });
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.send({ ok: true, auth: saved });
            }
            return reply.redirect('/super-admin/updates?status=git_auth_saved');
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Unable to save GitHub authorization.';
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.code(400).send({ ok: false, error: msg });
            }
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(msg));
        }
    });
    // Toggle automatic background checking, downloading, and installation
    app.post('/updates/git/auto-install', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const rawPreset = body.auto_check_interval_hours;
        const rawCustom = body.auto_check_custom_hours;
        const prevPolicy = ctx.gitReleaseService.getPolicy();
        let nextIntervalHours = prevPolicy.autoCheckIntervalHours;
        if (rawPreset === 'custom' && rawCustom) {
            const parsed = Number(rawCustom);
            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 720) {
                nextIntervalHours = parsed;
            }
        }
        else if (rawPreset) {
            const parsed = Number(rawPreset);
            if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 720) {
                nextIntervalHours = parsed;
            }
        }
        const autoCheckEnabled = body.auto_check === 'yes' || body.auto_check === 'on' || body.auto_check === 'true';
        const nextAutoCheckAt = autoCheckEnabled
            ? new Date(Date.now() + nextIntervalHours * 3600_000).toISOString()
            : null;
        const policy = ctx.gitReleaseService.updatePolicy({
            autoCheckEnabled,
            autoCheckIntervalHours: nextIntervalHours,
            nextAutoCheckAt,
            autoDownloadEnabled: body.auto_download === 'yes' || body.auto_download === 'on' || body.auto_download === 'true',
            autoInstallEnabled: body.auto_install === 'yes' || body.auto_install === 'on' || body.auto_install === 'true',
        });
        await ctx.audit.log({
            eventType: 'release.policy_updated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Updated automatic update policy (autoCheck=${policy.autoCheckEnabled}, interval=${policy.autoCheckIntervalHours}h, autoInstall=${policy.autoInstallEnabled})`,
        });
        if (String(req.headers.accept || '').includes('application/json')) {
            return reply.send({ ok: true, policy });
        }
        return reply.redirect('/super-admin/updates?status=auto_policy_saved');
    });
    // Schedule or reschedule a staged update installation
    app.post('/updates/git/schedule', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        if (session.role !== 'super_admin') {
            return reply.code(403).send('Super Admin required.');
        }
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        try {
            const scheduledAtRaw = String(body.scheduled_at || '').trim();
            const scheduledMs = Date.parse(scheduledAtRaw);
            if (!scheduledAtRaw || !Number.isFinite(scheduledMs) || scheduledMs <= Date.now()) {
                throw new Error('Choose a future date and time for scheduled installation.');
            }
            if (body.approve_risky_migrations === 'yes') {
                throw new Error('Risky migrations require immediate interactive approval and cannot be scheduled unattended.');
            }
            const policy = ctx.gitReleaseService.scheduleUpdate({
                releaseId: body.release_id || undefined,
                scheduledAt: new Date(scheduledMs).toISOString(),
                actor: session.email,
                approveRisky: false,
            });
            await ctx.audit.log({
                eventType: 'release.scheduled',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Scheduled release ${policy.scheduledReleaseId} for ${policy.scheduledAt}`,
            });
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.send({ ok: true, policy });
            }
            return reply.redirect('/super-admin/updates?status=git_scheduled');
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Unable to schedule update.';
            if (String(req.headers.accept || '').includes('application/json')) {
                return reply.code(400).send({ ok: false, error: msg });
            }
            return reply.redirect('/super-admin/updates?error=' + encodeURIComponent(msg));
        }
    });
    // Cancel a scheduled update installation
    app.post('/updates/git/schedule/cancel', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!(await requirePermission(req, reply, ctx, 'platform:update:execute')))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const policy = ctx.gitReleaseService.cancelSchedule(session.email);
        await ctx.audit.log({
            eventType: 'release.schedule_cancelled',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Cancelled scheduled update installation',
        });
        if (String(req.headers.accept || '').includes('application/json')) {
            return reply.send({ ok: true, policy });
        }
        return reply.redirect('/super-admin/updates?status=git_schedule_cancelled');
    });
}
