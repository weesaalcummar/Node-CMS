import fs from 'node:fs';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyFormbody from '@fastify/formbody';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fastifyCompress from '@fastify/compress';
import fastifyHelmet from '@fastify/helmet';
import nunjucks from 'nunjucks';
import crypto from 'node:crypto';
import path from 'node:path';
import { createAppPaths, ensurePrivateDirectories } from './paths.js';
import { resolveTrustProxyConfig } from '../middleware/security.js';
import { SUPER_ADMIN_LEGACY_GET_PREFIXES, SUPER_ADMIN_PREFIX, superAdminUrl } from './routes-registry.js';
import { ConfigStore } from '../config/config-store.js';
import { DatabaseManager } from '../database/database-manager.js';
import { CmsLogger } from './logger.js';
import { ReleaseManager } from './release-manager.js';
import { MaintenanceMode } from '../middleware/maintenance.js';
import { SessionService } from '../auth/session.js';
import { LoginRateLimiter } from '../auth/rate-limiter.js';
import { AuditService } from '../services/audit-service.js';
import { BackupService } from '../updater/backup-service.js';
import { UpdateEngine } from '../updater/update-engine.js';
import { UpdateTrustStore } from '../updater/trust-store.js';
import { GitReleaseService } from '../updater/git-release-service.js';
import { AutoUpdateScheduler } from '../updater/auto-update-scheduler.js';
import { InstallerService } from '../installer/installer-service.js';
import { attachSessionIfPresent, enforceAuthenticatedRequestIpPolicy } from '../middleware/auth-guard.js';
import { registerInstallerRoutes } from '../installer/installer-routes.js';
import { registerAuthRoutes, registerProfileRoutes } from '../auth/auth-routes.js';
import { registerDashboardRoutes } from '../dashboard/dashboard-routes.js';
import { registerUpdaterRoutes } from '../updater/updater-routes.js';
import { BackgroundTaskService } from '../services/background-task-service.js';
import { registerBackgroundTaskRoutes } from '../routes/task-routes.js';
import { MigrationEngine } from '../database/migrations.js';
import { RUNTIME_ADDITIVE_MIGRATIONS } from '../database/all-migrations.js';
import { seedEnterpriseBaseline } from '../enterprise/bootstrap.js';
import { SecretsVaultService } from '../enterprise/crypto-vault.js';
import { IpPolicyService } from '../enterprise/ip-policy.js';
import { JobsAndCacheService } from '../enterprise/jobs-cache.js';
import { WebhookService } from '../enterprise/webhook-service.js';
import { MigrationCenterService } from '../enterprise/migration-service.js';
import { MediaService } from '../enterprise/media-service.js';
import { registerCommWorkerHandler } from '../enterprise/comm-email-service.js';
import { regenerateMissingVariants } from '../enterprise/image-optimizer.js';
import { cmsAssetUrl, getBuildFingerprint, getReleaseAssetChecksums, resolveSafeReleaseAsset, } from './release-assets.js';
import { ACTIVE_PANEL_COOKIE } from '../enterprise/enterprise-context.js';
import { registerContextRoutes } from '../enterprise/routes-context.js';
import { registerModuleRoutes } from '../enterprise/routes-modules.js';
import { registerGovernanceRoutes } from '../enterprise/routes-governance.js';
import { registerApiRoutes } from '../enterprise/routes-api.js';
import { registerTenantAdminRoutes } from '../enterprise/routes-tenant.js';
import { registerPublicGatewayRoutes } from '../enterprise/routes-public.js';
import { registerMediaRoutes } from '../enterprise/routes-media.js';
import { PluginPackageService } from '../enterprise/plugin-package-service.js';
import { loadActiveCompiledPlugins } from '../enterprise/plugin-runtime.js';
import { registerNativeCmsDashboardWidgets } from '../enterprise/dashboard-widget-service.js';
import { buildViewContext } from './view-context.js';
import { MAX_UPLOAD_SIZE_BYTES, PRODUCT_NAME } from './constants.js';
import { formatDateTime } from '../utilities/format.js';
export async function createCmsApp(options = {}) {
    const paths = createAppPaths({
        appRoot: options.appRoot,
        releaseDir: options.releaseDir,
        sharedRoot: options.sharedRoot,
        releasesRoot: options.releasesRoot,
        pointerFile: options.pointerFile,
    });
    ensurePrivateDirectories(paths);
    // When running from a versioned release directory, keep root dist/views/errors/maintenance.njk synced
    // so an existing root supervisor serves the latest branded 503 maintenance page on subsequent restarts.
    try {
        const activeMaint = path.join(paths.viewsDir, 'errors', 'maintenance.njk');
        const rootDistMaint = path.join(paths.appRoot, 'dist', 'views', 'errors', 'maintenance.njk');
        if (fs.existsSync(activeMaint) && fs.existsSync(path.dirname(rootDistMaint)) && path.resolve(activeMaint) !== path.resolve(rootDistMaint)) {
            const srcBuf = fs.readFileSync(activeMaint);
            const dstBuf = fs.existsSync(rootDistMaint) ? fs.readFileSync(rootDistMaint) : null;
            if (!dstBuf || !srcBuf.equals(dstBuf)) {
                fs.writeFileSync(rootDistMaint, srcBuf);
            }
        }
    }
    catch {
        // Non-fatal: active release still serves its own maintenance.njk
    }
    const configStore = new ConfigStore(paths);
    const existingConfig = configStore.load();
    const logger = new CmsLogger(paths.logsDir, existingConfig?.logLevel || process.env.LOG_LEVEL || 'info', options.consoleLogging !== false);
    const dbManager = new DatabaseManager(paths);
    if (existingConfig?.installed) {
        try {
            dbManager.connect(existingConfig.database);
            logger.info('database', 'Initialized database connection', {
                driver: existingConfig.database.driver,
                prefix: existingConfig.database.prefix,
            });
            // Safely apply ONLY additive, backward-compatible migrations on startup (never destructive/incompatible)
            const migEngine = new MigrationEngine(dbManager.get(), paths.updateStateDir);
            const pending = await migEngine.inspectPending(RUNTIME_ADDITIVE_MIGRATIONS);
            const safePendingIds = pending.filter((p) => !p.requiresApproval).map((p) => p.id);
            const riskyPending = pending.filter((p) => p.requiresApproval);
            if (riskyPending.length > 0) {
                logger.warn('database', 'Pending database migrations require explicit administrative approval', {
                    migrations: riskyPending.map((m) => `${m.id} (${m.classification})`),
                });
            }
            if (safePendingIds.length > 0) {
                await migEngine.runUp(RUNTIME_ADDITIVE_MIGRATIONS.filter((m) => safePendingIds.includes(m.id)), { allowRisky: false });
            }
            await seedEnterpriseBaseline(dbManager.get(), existingConfig.siteName);
            logger.info('enterprise', 'Enterprise schema and baseline verified.');
        }
        catch (err) {
            await dbManager.close().catch(() => { });
            logger.error('database', 'Failed to connect using stored configuration', {
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    else {
        const legacyCfgPath = path.join(paths.appRoot, 'private', 'config', 'app.json');
        if (fs.existsSync(legacyCfgPath) && paths.configFile !== legacyCfgPath) {
            logger.warn('config', 'Existing installation detected in private/config/app.json while active sharedRoot has no config. Run scripts/migrate-private-to-shared.mjs to migrate persistent storage safely.');
        }
        if (options.consoleLogging !== false) {
            logger.info('installer', 'CMS not yet installed. Web installer is available at /install.');
        }
    }
    const releaseManager = new ReleaseManager(paths, options.requestReload);
    const maintenance = new MaintenanceMode(paths);
    // Do NOT unconditionally clear maintenance mode here (UPD-01):
    // Manually enabled maintenance must be preserved across restarts.
    // Only updater-owned maintenance is cleared by activation-queue.ts after health + active-release verification.
    const sessions = new SessionService(() => dbManager.get());
    const rateLimiter = new LoginRateLimiter(() => dbManager.get());
    const audit = new AuditService(() => (dbManager.isConnected() ? dbManager.get() : null));
    const backgroundTasks = new BackgroundTaskService(path.join(paths.sharedRoot, 'state'), audit, {
        verifyInterruptedInstall: (task) => {
            const targetVer = String(task.meta?.targetVersion || '').replace(/^v/i, '').trim();
            const targetSha = String(task.meta?.targetCommitSha || '').trim();
            if (!targetVer && !targetSha)
                return false;
            const ptr = releaseManager.getPointer();
            const activeVer = String(ptr?.activeVersion || '').replace(/^v/i, '').split('-')[0]?.trim() || '';
            const activeSha = String(ptr?.productionCommitSha || '').trim();
            if (targetSha && activeSha && targetSha === activeSha)
                return true;
            if (targetVer && activeVer && targetVer === activeVer)
                return true;
            return false;
        },
    });
    const backupService = new BackupService(paths, () => dbManager.get());
    const interruptedRestore = backupService.detectInterruptedRestore();
    if (interruptedRestore) {
        logger.warn('backup', `Detected interrupted restoration (${interruptedRestore.opId}) at stage "${interruptedRestore.stage}". Enabling maintenance protection.`, {
            backupId: interruptedRestore.backupId,
            safetyBackupId: interruptedRestore.safetyBackupId,
        });
        maintenance.enable('restoration_interrupted', 'system-recovery');
        // If the database itself was torn mid-DDL (administrators table missing or empty),
        // HTTP login is impossible. Automatically recover from the verified pre-restoration
        // safety backup under exclusive lock with bounded retries (max 3).
        if (dbManager.isConnected() && interruptedRestore.safetyBackupId && (interruptedRestore.retryCount || 0) < 3) {
            let adminsHealthy = false;
            try {
                const db = dbManager.get();
                if (await db.tableExists('administrators')) {
                    const check = await db.query(`SELECT id FROM ${db.table('administrators')} LIMIT 1`);
                    adminsHealthy = check.rows.length > 0;
                }
            }
            catch {
                adminsHealthy = false;
            }
            if (!adminsHealthy) {
                try {
                    logger.warn('backup', `Administrators table unavailable after interrupted restoration (${interruptedRestore.opId}); executing automatic startup recovery from safety backup ${interruptedRestore.safetyBackupId}.`);
                    const recovered = await backupService.recoverInterruptedRestore({
                        strategy: 'rollback_to_safety',
                        preserveSessions: false,
                        preserveBackups: true,
                        restoreConfig: true,
                    });
                    maintenance.disable();
                    logger.info('backup', `Automatic startup recovery completed (${recovered.opId}) in ${recovered.durationMs}ms (${recovered.restoredTables.length} tables). Exited maintenance.`);
                    await audit.log({
                        eventType: 'backup.auto_startup_recovery',
                        actorEmail: 'system-auto-recovery',
                        summary: `Auto-recovered torn database (${recovered.opId}) from safety backup ${recovered.restoredBackupId} (${recovered.restoredTables.length} tables, ${recovered.durationMs}ms)`,
                    }).catch(() => { });
                }
                catch (autoErr) {
                    logger.error('backup', `Automatic startup recovery failed for ${interruptedRestore.opId}; keeping maintenance protection enabled.`, {
                        error: autoErr instanceof Error ? autoErr.message : String(autoErr),
                    });
                }
            }
        }
    }
    const updateTrustStore = new UpdateTrustStore(paths, () => (dbManager.isConnected() ? dbManager.get() : null));
    const gitReleaseService = new GitReleaseService({
        paths,
        configStore,
        getDb: () => (dbManager.isConnected() ? dbManager.get() : null),
        releaseManager,
        backupService,
        maintenance,
        logger,
        audit,
    });
    const pluginPackages = new PluginPackageService(paths, () => dbManager.get());
    const autoUpdateScheduler = new AutoUpdateScheduler({
        configStore,
        gitReleaseService,
        logger,
        pluginPackages,
        releaseManager,
        backupService,
    });
    const updateEngine = new UpdateEngine({
        paths,
        configStore,
        getDb: () => dbManager.get(),
        releaseManager,
        maintenance,
        backupService,
        logger,
        audit,
        extraTrustedKeys: options.extraTrustedKeys,
        allowSameVersionReinstall: options.allowSameVersionReinstall,
        skipAutoReload: options.skipAutoReload,
        trustStore: updateTrustStore,
    });
    const installerService = new InstallerService(paths, configStore, async (installedCfg) => {
        dbManager.connect(installedCfg.database);
        logger.setLevel(installedCfg.logLevel);
        try {
            const envVaultKey = process.env.BH_VAULT_KEY?.trim();
            if (!envVaultKey || envVaultKey.length < 16) {
                const res = await vault.migrateToDedicatedVaultKey(paths.configDir);
                if (!res.alreadyDedicated) {
                    logger.info('security', 'Provisioned dedicated vault encryption key on fresh install', {
                        migratedCount: res.migratedCount,
                    });
                }
            }
        }
        catch (vaultErr) {
            logger.warn('security', 'Deferred dedicated vault.key provisioning during install hook', {
                error: vaultErr instanceof Error ? vaultErr.message : String(vaultErr),
            });
        }
        logger.info('installer', 'BasketHunt Enterprise CMS installed successfully', {
            version: installedCfg.version,
        });
    });
    const vault = new SecretsVaultService(() => dbManager.get(), () => configStore.getSessionSecret(), paths.configDir);
    // Phase 6.6A (AUD-03): Automatically provision dedicated vault.key or transactionally migrate
    // legacy sessionSecret-encrypted vault rows on startup when BH_VAULT_KEY is not set.
    if (configStore.isInstalled() && dbManager.isConnected()) {
        const envVaultKey = process.env.BH_VAULT_KEY?.trim();
        if (!envVaultKey || envVaultKey.length < 16) {
            try {
                if (vault.getKeySource() === 'session_secret') {
                    const migRes = await vault.migrateToDedicatedVaultKey(paths.configDir);
                    if (!migRes.alreadyDedicated) {
                        logger.info('security', 'Migrated vault encryption to dedicated vault.key', {
                            migratedCount: migRes.migratedCount,
                        });
                    }
                }
            }
            catch (vaultErr) {
                logger.error('security', 'Dedicated vault.key provisioning/migration failed; refusing to regenerate key', {
                    error: vaultErr instanceof Error ? vaultErr.message : String(vaultErr),
                });
            }
        }
    }
    const ipPolicy = new IpPolicyService(() => dbManager.get());
    const jobsCache = new JobsAndCacheService(() => dbManager.get());
    const webhooks = new WebhookService(() => dbManager.get(), vault);
    const migrationCenter = new MigrationCenterService(paths, () => dbManager.get());
    const ctx = {
        paths,
        configStore,
        dbManager,
        logger,
        releaseManager,
        maintenance,
        sessions,
        rateLimiter,
        audit,
        backgroundTasks,
        backupService,
        updateEngine,
        updateTrustStore,
        gitReleaseService,
        autoUpdateScheduler,
        installerService,
        vault,
        ipPolicy,
        jobsCache,
        webhooks,
        migrationCenter,
        pluginPackages,
        media: undefined,
        bootTime: Date.now(),
    };
    ctx.media = new MediaService(ctx);
    const app = Fastify({
        logger: false,
        trustProxy: resolveTrustProxyConfig(process.env.TRUST_PROXY),
        bodyLimit: 1024 * 1024 * 2, // 2 MB for forms/JSON; uploads stream via multipart
    });
    app.decorate('ctx', ctx);
    // Configure Nunjucks template engine with strict automatic HTML escaping.
    // Enable compiled template caching unless explicitly running in NODE_ENV=development (ARCH-10).
    const env = nunjucks.configure(paths.viewsDir, {
        autoescape: true,
        throwOnUndefined: false,
        noCache: process.env.NODE_ENV === 'development',
    });
    const hashAsset = (relPath) => {
        try {
            const full = path.join(paths.publicDir, relPath);
            if (fs.existsSync(full)) {
                return crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').slice(0, 12);
            }
        }
        catch {
            // fallback to CMS_VERSION
        }
        return ctx.configStore.get()?.version || '1.1.7';
    };
    const buildFingerprint = getBuildFingerprint(paths);
    const assetChecksums = getReleaseAssetChecksums(paths);
    env.addGlobal('buildFingerprint', buildFingerprint);
    env.addGlobal('assetBaseUrl', `/cms-assets/${encodeURIComponent(buildFingerprint)}`);
    env.addGlobal('assetChecksums', assetChecksums);
    env.addGlobal('cmsAsset', (relPath) => cmsAssetUrl(buildFingerprint, relPath));
    env.addGlobal('assetVersions', {
        css: assetChecksums['css/baskethunt.css'] || hashAsset('assets/css/baskethunt.css'),
        cmsJs: assetChecksums['js/cms.js'] || hashAsset('assets/js/cms.js'),
        htmxJs: assetChecksums['js/htmx.min.js'] || hashAsset('assets/js/htmx.min.js'),
        alpineJs: assetChecksums['js/alpine.min.js'] || hashAsset('assets/js/alpine.min.js'),
    });
    env.addFilter('datefmt', (val, tz = 'UTC') => formatDateTime(val, tz));
    env.addFilter('shortid', (val, len = 12) => (val ? String(val).slice(0, len) : '—'));
    env.addFilter('initials', (val) => {
        const parts = String(val || 'SA').trim().split(/\s+/).filter(Boolean);
        if (parts.length === 0)
            return 'SA';
        if (parts.length === 1)
            return parts[0].slice(0, 2).toUpperCase();
        return `${parts[0][0] || ''}${parts[parts.length - 1][0] || ''}`.toUpperCase();
    });
    app.decorateReply('view', function (template, data = {}) {
        const html = env.render(template, buildViewContext(data));
        return this.type('text/html; charset=utf-8').send(html);
    });
    // Security headers compatible with HTMX, Alpine.js, and reverse proxy / preview iframes
    const isProd = process.env.NODE_ENV === 'production';
    await app.register(fastifyHelmet, {
        frameguard: false,
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
                styleSrc: ["'self'", "'unsafe-inline'"],
                imgSrc: ["'self'", 'data:'],
                fontSrc: ["'self'"],
                connectSrc: ["'self'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'"],
                frameAncestors: isProd ? ["'self'"] : ["'self'", 'https:'],
                ...(isProd ? {} : { upgradeInsecureRequests: null }),
            },
        },
        crossOriginEmbedderPolicy: false,
        referrerPolicy: { policy: 'same-origin' },
        hsts: isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
    });
    await app.register(fastifyCompress, {
        encodings: ['br', 'gzip', 'deflate'],
        threshold: 1024,
    });
    await app.register(fastifyCookie, {
        secret: configStore.getSessionSecret(),
    });
    await app.register(fastifyFormbody);
    await app.register(fastifyMultipart, {
        limits: {
            fileSize: MAX_UPLOAD_SIZE_BYTES,
            files: 1,
            fields: 20,
        },
    });
    // Expose ONLY public/ assets over HTTP (never private/, shared/, src/, logs/, backups/)
    await app.register(fastifyStatic, {
        root: path.join(paths.publicDir, 'assets'),
        prefix: '/assets/',
        prefixAvoidTrailingSlash: true,
        wildcard: false,
        decorateReply: false,
        maxAge: process.env.NODE_ENV === 'production' ? '30d' : '7d',
        setHeaders: (res, filePath) => {
            if (/\.(css|js|svg|png|webp|woff2?)$/i.test(filePath)) {
                res.header('Cache-Control', process.env.NODE_ENV === 'production' ? 'public, max-age=2592000' : 'public, max-age=604800');
            }
        },
    });
    const perfTraceEnabled = process.env.BH_PERF_TRACE === 'true';
    if (perfTraceEnabled) {
        app.addHook('onRequest', async (req) => {
            req.__perfStartNs = process.hrtime.bigint();
        });
        app.addHook('onSend', async (req, reply, payload) => {
            const urlPath = (req.url.split('?')[0] || '/').toLowerCase();
            // Never disclose authentication timing breakdowns publicly
            if (urlPath === '/login' || urlPath.startsWith('/login/') || urlPath.startsWith('/auth/')) {
                return payload;
            }
            const start = req.__perfStartNs;
            if (start !== undefined) {
                const durMs = Number(process.hrtime.bigint() - start) / 1e6;
                reply.header('Server-Timing', `app;dur=${durMs.toFixed(2)}`);
            }
            return payload;
        });
    }
    // Global request lifecycle: block private paths, handle maintenance, attach session
    app.addHook('onRequest', async (req, reply) => {
        const urlPath = (req.url.split('?')[0] || '/').toLowerCase();
        // Fast-path bypass for immutable fingerprinted assets, static assets, and liveness probes (ARCH-02)
        if (urlPath.startsWith('/cms-assets/') ||
            urlPath.startsWith('/assets/') ||
            urlPath === '/livez' ||
            urlPath === '/readyz') {
            if (urlPath === '/livez' || urlPath === '/readyz') {
                reply.header('X-Robots-Tag', 'noindex, nofollow');
                reply.header('Cache-Control', 'no-store, private');
            }
            return;
        }
        // Hard block attempts to probe internal/private/source/log files
        const blockedPrefixes = [
            '/private',
            '/shared',
            '/src',
            '/bootstrap',
            '/tools',
            '/tests',
            '/node_modules',
            '/log',
            '/logs',
            '/.env',
            '/.git',
            '/current-release.json',
            '/app.cjs',
            '/package.json',
        ];
        const isMigrationSourceProbe = urlPath.startsWith('/migrations/') && /\.(ts|js|mjs|cjs|sql|json)$/.test(urlPath);
        if (isMigrationSourceProbe ||
            blockedPrefixes.some((p) => urlPath === p || urlPath.startsWith(p + '/'))) {
            return reply.code(404).view('errors/error.njk', {
                title: 'Not Found',
                statusCode: 404,
                message: 'The requested resource does not exist.',
            });
        }
        if (urlPath !== '/' && !urlPath.startsWith('/public/') && !urlPath.startsWith('/assets/') && !urlPath.startsWith('/cms-assets/') &&
            urlPath !== '/sitemap.xml' && urlPath !== '/robots.txt') {
            reply.header('X-Robots-Tag', 'noindex, nofollow');
        }
        // Never publicly cache authenticated/admin HTML pages
        if (!urlPath.startsWith('/assets/') && !urlPath.startsWith('/cms-assets/')) {
            reply.header('Cache-Control', 'no-store, private');
            reply.header('Pragma', 'no-cache');
        }
        const isHealthProbe = urlPath === '/health' ||
            urlPath.startsWith('/health/') ||
            urlPath === '/livez' ||
            urlPath === '/readyz' ||
            urlPath === '/api/v1/health';
        // Controlled maintenance mode gate (allow health probes, assets, public branding/media, and update job polling).
        // When maintenance was triggered by an interrupted restoration, also allow /login and
        // /super-admin/updates so a Super Admin can authenticate and execute recovery.
        const maintState = ctx.maintenance.isActive() ? ctx.maintenance.getState() : null;
        const isRestoreRecoveryPath = maintState?.reason === 'restoration_interrupted' &&
            (urlPath === '/login' ||
                urlPath === '/super-admin/updates' ||
                urlPath === '/super-admin/updates/backups/progress' ||
                urlPath === '/super-admin/updates/backups/recover-restore');
        if (maintState &&
            !isHealthProbe &&
            !isRestoreRecoveryPath &&
            !urlPath.startsWith('/assets/') &&
            !urlPath.startsWith('/cms-assets/') &&
            !urlPath.startsWith('/branding/public/') &&
            !urlPath.startsWith('/media/public/') &&
            !urlPath.startsWith('/updates/jobs/') &&
            !urlPath.startsWith('/super-admin/updates/jobs/')) {
            return reply.header('Retry-After', '10').header('Cache-Control', 'no-store').code(503).view('errors/maintenance.njk', {
                title: 'Maintenance in Progress',
                reason: maintState.reason || 'Applying BasketHunt Enterprise CMS update.',
                startedAt: maintState.startedAt,
            });
        }
        if (!urlPath.startsWith('/assets/') &&
            !urlPath.startsWith('/cms-assets/') &&
            !urlPath.startsWith('/branding/public/') &&
            !urlPath.startsWith('/media/public/') &&
            !isHealthProbe) {
            await attachSessionIfPresent(req, ctx);
        }
    });
    app.addHook('preHandler', async (req, reply) => {
        if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected())
            return;
        const urlPath = (req.url.split('?')[0] || '/').toLowerCase();
        if (urlPath === '/super-admin' || urlPath.startsWith('/super-admin/')) {
            if (!req.cmsSession) {
                if (String(req.headers.accept || '').includes('application/json')) {
                    return reply.code(401).send({ error: 'Authentication required.' });
                }
                return reply.redirect('/login');
            }
            if (req.cmsSession.role !== 'super_admin') {
                if (String(req.headers.accept || '').includes('application/json')) {
                    return reply.code(403).send({ error: 'Super Administrator authorization required.' });
                }
                return reply.code(403).view('errors/error.njk', {
                    title: 'Forbidden',
                    statusCode: 403,
                    message: 'Super Administrator authorization is required to access /super-admin.',
                });
            }
            if (req.cookies?.[ACTIVE_PANEL_COOKIE] === 'tenant_admin') {
                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    return reply.code(403).send({
                        error: 'Super Admin actions are blocked while operating in Tenant Admin panel. Switch back to Super Admin panel first.',
                    });
                }
                if (String(req.headers.accept || '').includes('application/json')) {
                    return reply.code(403).send({ error: 'Active panel is Tenant Admin. Switch to Super Admin panel to access /super-admin.' });
                }
                return reply.redirect('/admin');
            }
        }
        const isSharedMediaDelivery = urlPath.startsWith('/media/file/') ||
            urlPath.startsWith('/media/preview/') ||
            urlPath.startsWith('/media/public/') ||
            urlPath.startsWith('/media/signed/');
        const matchesLegacySa = !isSharedMediaDelivery &&
            SUPER_ADMIN_LEGACY_GET_PREFIXES.some((p) => urlPath === p || urlPath.startsWith(p + '/'));
        if (matchesLegacySa) {
            if (!req.cmsSession) {
                if (String(req.headers.accept || '').includes('application/json')) {
                    return reply.code(401).send({ error: 'Authentication required.' });
                }
                return reply.redirect('/login');
            }
            if (req.cmsSession.role !== 'super_admin') {
                return reply.code(403).send({ error: 'Super Administrator authorization required.' });
            }
            if (req.method === 'GET' || req.method === 'HEAD') {
                return reply.redirect(superAdminUrl(req.url));
            }
            return reply.code(410).send({
                error: `Legacy Super Admin endpoint retired. Use ${superAdminUrl(urlPath)}.`,
                canonicalUrl: superAdminUrl(urlPath),
            });
        }
        if (!req.cmsSession || req.cmsSession.role === 'super_admin')
            return;
        const isExempt = urlPath === '/' ||
            urlPath === '/favicon.ico' ||
            urlPath === '/robots.txt' ||
            urlPath === '/sitemap.xml' ||
            urlPath === '/health' ||
            urlPath.startsWith('/health/') ||
            urlPath === '/livez' ||
            urlPath === '/readyz' ||
            urlPath === '/api/v1/health' ||
            urlPath.startsWith('/assets/') ||
            urlPath.startsWith('/cms-assets/') ||
            urlPath.startsWith('/branding/public/') ||
            urlPath.startsWith('/media/public/') ||
            urlPath === '/public' ||
            urlPath.startsWith('/public/') ||
            urlPath === '/install' ||
            urlPath.startsWith('/install/') ||
            urlPath === '/login' ||
            urlPath.startsWith('/login/') ||
            urlPath.startsWith('/auth/') ||
            urlPath === '/logout' ||
            urlPath === '/logout-all';
        if (isExempt)
            return;
        const allowed = await enforceAuthenticatedRequestIpPolicy(req, reply, ctx);
        if (!allowed)
            return reply;
    });
    // Dedicated release-aware asset delivery route (bypasses upstream /assets/* document root caches)
    app.get('/cms-assets/:fingerprint/*', async (req, reply) => {
        const params = req.params;
        if (!params.fingerprint || params.fingerprint !== buildFingerprint) {
            return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Asset fingerprint mismatch or expired release.' });
        }
        const asset = resolveSafeReleaseAsset(paths, params['*'] || '');
        if (!asset) {
            return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Asset not found.' });
        }
        if (req.headers['if-none-match'] === asset.etag) {
            return reply.code(304).send();
        }
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('ETag', asset.etag);
        reply.header('Content-Length', String(asset.size));
        reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        if (asset.mimeType === 'image/svg+xml') {
            reply.header('Content-Security-Policy', 'sandbox');
        }
        if (req.method === 'HEAD') {
            return reply.type(asset.mimeType).code(200).send();
        }
        const stream = fs.createReadStream(asset.filePath);
        return reply.type(asset.mimeType).send(stream);
    });
    // Serve default favicon directly (eliminates 302 redirect round-trip on first load)
    const defaultFaviconAsset = resolveSafeReleaseAsset(paths, 'images/brand/site-icon-32.png');
    app.get('/favicon.ico', async (req, reply) => {
        if (!defaultFaviconAsset) {
            return reply.code(404).send();
        }
        if (req.headers['if-none-match'] === defaultFaviconAsset.etag) {
            return reply.code(304).send();
        }
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('ETag', defaultFaviconAsset.etag);
        reply.header('Content-Length', String(defaultFaviconAsset.size));
        reply.header('Cache-Control', 'public, max-age=86400');
        if (req.method === 'HEAD') {
            return reply.type(defaultFaviconAsset.mimeType).code(200).send();
        }
        return reply.type(defaultFaviconAsset.mimeType).send(fs.createReadStream(defaultFaviconAsset.filePath));
    });
    // Register modular route groups
    registerCommWorkerHandler(ctx);
    registerInstallerRoutes(app, ctx);
    registerAuthRoutes(app, ctx);
    registerProfileRoutes(app, ctx);
    registerDashboardRoutes(app, ctx);
    registerBackgroundTaskRoutes(app, ctx);
    await app.register(async (sa) => {
        registerProfileRoutes(sa, ctx);
        registerUpdaterRoutes(sa, ctx);
        registerModuleRoutes(sa, ctx);
    }, { prefix: SUPER_ADMIN_PREFIX });
    registerContextRoutes(app, ctx);
    registerGovernanceRoutes(app, ctx);
    registerMediaRoutes(app, ctx);
    registerApiRoutes(app, ctx);
    registerTenantAdminRoutes(app, ctx);
    registerNativeCmsDashboardWidgets(ctx);
    registerPublicGatewayRoutes(app, ctx);
    await loadActiveCompiledPlugins(app, ctx, ctx.pluginPackages);
    if (process.env.BH_DISABLE_AUTO_UPDATER !== 'true') {
        autoUpdateScheduler.start();
    }
    const baseWorkerIntervalMs = Number(process.env.BH_JOB_WORKER_INTERVAL_MS || '2000');
    const maxIdleWorkerIntervalMs = Math.max(baseWorkerIntervalMs, 15_000);
    let currentWorkerDelayMs = baseWorkerIntervalMs;
    let jobWorkerStopped = false;
    let jobWorkerTimer = null;
    const scheduleNextJobPoll = (delayMs) => {
        if (jobWorkerStopped)
            return;
        jobWorkerTimer = setTimeout(async () => {
            if (jobWorkerStopped)
                return;
            let processed = 0;
            if (ctx.configStore.isInstalled() && dbManager.isConnected()) {
                try {
                    const res = await ctx.jobsCache.processNextBatch(5);
                    processed = Number(res?.processed || 0);
                }
                catch {
                    // ignore transient worker error
                }
            }
            currentWorkerDelayMs =
                processed > 0
                    ? baseWorkerIntervalMs
                    : Math.min(maxIdleWorkerIntervalMs, Math.round(currentWorkerDelayMs * 1.5));
            scheduleNextJobPoll(currentWorkerDelayMs);
        }, delayMs);
        jobWorkerTimer.unref?.();
    };
    scheduleNextJobPoll(baseWorkerIntervalMs);
    const imageBackfillTimer = setTimeout(() => {
        if (process.env.BH_DISABLE_IMAGE_BACKFILL !== 'true' && ctx.configStore.isInstalled() && dbManager.isConnected()) {
            void regenerateMissingVariants(ctx, { batchSize: 10 }).catch(() => { });
        }
    }, 8000);
    imageBackfillTimer.unref?.();
    app.addHook('onClose', async () => {
        jobWorkerStopped = true;
        if (jobWorkerTimer)
            clearTimeout(jobWorkerTimer);
        clearTimeout(imageBackfillTimer);
        autoUpdateScheduler.stop();
        backgroundTasks.dispose();
    });
    // 404 handler
    app.setNotFoundHandler(async (req, reply) => {
        const accept = String(req.headers.accept || '');
        if (accept.includes('application/json')) {
            return reply.code(404).send({ error: 'Not found' });
        }
        return reply.code(404).view('errors/error.njk', {
            title: `Not Found · ${PRODUCT_NAME}`,
            statusCode: 404,
            message: 'The page you requested could not be found.',
        });
    });
    // Safe error handler (never expose stack traces in production)
    app.setErrorHandler(async (err, req, reply) => {
        const e = err;
        const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
        ctx.logger.error('http', `Request failed: ${req.method} ${req.url}`, {
            status,
            code: e.code,
            message: e.message,
        });
        const safeMessage = status >= 500 && process.env.NODE_ENV === 'production'
            ? 'An internal server error occurred. Details have been recorded in the system log.'
            : e.message || 'An unexpected error occurred.';
        if (req.headers['hx-request']) {
            return reply.code(status).type('text/html; charset=utf-8').send(`<div class="bh-alert bh-alert-error" role="alert">${safeMessage.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>`);
        }
        if (String(req.headers.accept || '').includes('application/json')) {
            return reply.code(status).send({ error: safeMessage });
        }
        return reply.code(status).view('errors/error.njk', {
            title: `Error ${status} · ${PRODUCT_NAME}`,
            statusCode: status,
            message: safeMessage,
        });
    });
    // Fix fastifyStatic mount path carefully: verify files exist under public/assets
    app.addHook('onClose', async () => {
        await logger.flush();
        await dbManager.close();
    });
    return { app, ctx };
}
