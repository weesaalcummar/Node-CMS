import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { CMS_VERSION, MAX_UPLOAD_SIZE_BYTES, PRODUCT_NAME, SUPPORTED_LANGUAGES, SUPPORTED_TIMEZONES, } from '../core/constants.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp } from '../middleware/security.js';
import { formatBytes, formatUptime, sanitizeSlugUrl } from '../utilities/format.js';
import { getAvailableDiskBytes } from '../utilities/fs-safe.js';
import { probeFullHealth, probeLiveness } from '../core/health-service.js';
import { buildEnterpriseViewData, requireSuperAdmin } from '../enterprise/enterprise-context.js';
function computeInitials(name) {
    const parts = String(name || 'SA').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0)
        return 'SA';
    if (parts.length === 1)
        return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0] || ''}${parts[parts.length - 1][0] || ''}`.toUpperCase();
}
const diskStatsCache = new Map();
function getDiskStats(targetDir) {
    const now = Date.now();
    const cached = diskStatsCache.get(targetDir);
    if (cached && cached.expiresAt > now) {
        return cached.value;
    }
    let value = { freeBytes: 0, totalBytes: -1, usedPct: 0 };
    try {
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(targetDir);
            const total = Number(st.bsize) * Number(st.blocks);
            const free = Number(st.bsize) * Number(st.bavail);
            const usedPct = total > 0 ? Math.min(100, Math.max(0, ((total - free) / total) * 100)) : 0;
            value = { freeBytes: free, totalBytes: total, usedPct: Number(usedPct.toFixed(1)) };
            diskStatsCache.set(targetDir, { value, expiresAt: now + 15_000 });
            return value;
        }
    }
    catch {
        // Fallback below
    }
    const free = getAvailableDiskBytes(targetDir);
    value = { freeBytes: free, totalBytes: -1, usedPct: 0 };
    diskStatsCache.set(targetDir, { value, expiresAt: now + 15_000 });
    return value;
}
const settingsSchema = z.object({
    site_name: z.string().trim().min(2).max(120),
    site_url: z.string().trim().min(4).max(255),
    timezone: z.string().trim().refine((v) => SUPPORTED_TIMEZONES.includes(v), 'Unsupported timezone'),
    language: z.string().trim().refine((v) => SUPPORTED_LANGUAGES.some((l) => l.code === v), 'Unsupported language'),
    log_level: z.enum(['debug', 'info', 'warn', 'error']),
    backup_retention_count: z.coerce.number().int().min(2).max(50),
});
// Read the loaded release once, independently of any pending release or pointer switch.
function runningBuild(releaseDir) {
    try {
        const info = JSON.parse(fs.readFileSync(path.join(releaseDir, 'BUILD-INFO.json'), 'utf8'));
        return typeof info?.commitSha === 'string' && /^[a-f0-9]{40}$/i.test(info.commitSha)
            ? info.commitSha.slice(0, 8) : null;
    }
    catch {
        return null;
    }
}
export function registerDashboardRoutes(app, ctx) {
    const buildId = runningBuild(ctx.paths.releaseDir);
    // Separated Application Liveness Probe (HTTP 200 whenever HTTP process is responsive)
    const handleLiveness = async (_req, reply) => {
        return reply.code(200).send(probeLiveness(ctx));
    };
    app.get('/health/live', handleLiveness);
    app.get('/livez', handleLiveness);
    // Separated Production Readiness Probe (HTTP 503 unless installed, DB connected & live, storage writable, and not in maintenance)
    const handleReadiness = async (_req, reply) => {
        const report = await probeFullHealth(ctx);
        return reply.code(report.httpStatus).send({
            status: report.readiness.status,
            ready: report.readiness.ready,
            database: report.database,
            readiness: report.readiness,
            maintenance: report.maintenance,
            installed: report.installed,
            timestamp: report.timestamp,
        });
    };
    app.get('/health/ready', handleReadiness);
    app.get('/readyz', handleReadiness);
    // Combined Health, Liveness, Database Connectivity & Production Readiness endpoint
    app.get('/health', async (_req, reply) => {
        const report = await probeFullHealth(ctx);
        return reply.code(report.httpStatus).send(report);
    });
    // Main administration dashboard
    app.get('/super-admin', async (req, reply) => {
        if (!ctx.configStore.isInstalled()) {
            return reply.redirect('/install');
        }
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        if (session.role !== 'super_admin') {
            return reply.redirect('/admin/users');
        }
        const cfg = ctx.configStore.get();
        const db = ctx.dbManager.get();
        const [ping, auditLogs, enterprise, countsRes] = await Promise.all([
            db.ping().catch(() => ({ ok: false, latencyMs: -1, version: 'unavailable' })),
            ctx.audit.listRecent(12).catch(() => []),
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db
                .query(`SELECT
            (SELECT COUNT(*) FROM ${db.table('plugins')} WHERE status = 'active') AS active_plugins,
            (SELECT COUNT(*) FROM ${db.table('detachable_modules')}) AS module_count,
            (SELECT COUNT(*) FROM ${db.table('migration_archives')}) AS migration_archives,
            (SELECT COUNT(*) FROM ${db.table('backups')}) AS backup_count`)
                .catch(() => ({
                rows: [{ active_plugins: 0, module_count: 9, migration_archives: 0, backup_count: 0 }],
            })),
        ]);
        const mem = process.memoryUsage();
        const diskStats = getDiskStats(ctx.paths.sharedRoot);
        const activePointer = ctx.releaseManager.getPointer();
        const countsRow = countsRes.rows[0] || { active_plugins: 0, module_count: 9, migration_archives: 0, backup_count: 0 };
        return reply.view('dashboard/index.njk', {
            title: `System Health · ${PRODUCT_NAME}`,
            activeNav: 'dashboard',
            session,
            ...enterprise,
            adminInitials: computeInitials(session.fullName),
            csrfToken: session.csrfToken,
            productName: PRODUCT_NAME,
            siteName: cfg.siteName,
            siteUrl: cfg.siteUrl,
            cmsVersion: cfg.version || CMS_VERSION,
            buildId,
            installedAt: cfg.installedAt,
            timezone: cfg.timezone,
            language: cfg.language,
            dbHealth: {
                ok: ping.ok,
                status: ping.ok ? 'connected' : 'disconnected',
                driver: db.driver === 'mariadb' ? 'MariaDB / MySQL' : 'SQLite (Local)',
                version: ping.version,
                latencyMs: ping.latencyMs,
                prefix: db.prefix,
            },
            readinessSummary: {
                liveness: 'alive',
                database: ping.ok ? 'connected' : 'disconnected',
                readiness: ping.ok && !ctx.maintenance.isActive() ? 'healthy' : 'unavailable',
            },
            systemHealth: {
                nodeVersion: process.version,
                platform: `${os.platform()} ${os.arch()}`,
                uptime: formatUptime((Date.now() - ctx.bootTime) / 1000),
                memoryRss: formatBytes(mem.rss),
                memoryHeap: formatBytes(mem.heapUsed),
                maxUploadLabel: formatBytes(MAX_UPLOAD_SIZE_BYTES),
                diskFree: formatBytes(diskStats.freeBytes),
                diskTotal: diskStats.totalBytes > 0 ? formatBytes(diskStats.totalBytes) : '—',
                diskUsedPct: diskStats.usedPct,
                environment: process.env.NODE_ENV || 'development',
            },
            updateStatus: {
                activeVersion: activePointer?.activeVersion || cfg.version || CMS_VERSION,
                previousVersion: activePointer?.previousVersion || null,
                locked: ctx.updateEngine.isUpdateLocked(),
                maintenance: ctx.maintenance.isActive(),
                backupCount: Number(countsRow.backup_count || 0),
            },
            auditLogs,
            enterpriseStats: {
                activePlugins: Number(countsRow.active_plugins || 0),
                moduleCount: Number(countsRow.module_count || 9),
                migrationArchives: Number(countsRow.migration_archives || 0),
            },
        });
    });
    // Essential Settings
    app.get('/super-admin/settings', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const cfg = ctx.configStore.get();
        const query = req.query;
        const recentLogs = await ctx.logger.readRecentAsync(40);
        const [auditLogs, enterprise] = await Promise.all([
            ctx.audit.listRecent(25),
            buildEnterpriseViewData(req, ctx),
        ]);
        return reply.view('dashboard/settings.njk', {
            title: `System Settings · ${PRODUCT_NAME}`,
            activeNav: 'settings',
            session,
            ...enterprise,
            adminInitials: computeInitials(session.fullName),
            csrfToken: session.csrfToken,
            siteName: cfg.siteName,
            cmsVersion: cfg.version,
            config: cfg,
            timezones: SUPPORTED_TIMEZONES,
            languages: SUPPORTED_LANGUAGES,
            recentLogs,
            auditLogs,
            timezone: cfg.timezone,
            notice: query.status === 'saved' ? 'Settings updated successfully.' : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/settings', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const parsed = settingsSchema.safeParse(req.body || {});
        if (!parsed.success) {
            return reply.redirect('/super-admin/settings?error=' + encodeURIComponent(parsed.error.issues[0]?.message || 'Invalid settings input.'));
        }
        let normalizedUrl;
        try {
            normalizedUrl = sanitizeSlugUrl(parsed.data.site_url);
        }
        catch {
            return reply.redirect('/super-admin/settings?error=' + encodeURIComponent('Website URL must start with http:// or https://'));
        }
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        const updates = [
            ['site_name', parsed.data.site_name, 'general'],
            ['site_url', normalizedUrl, 'general'],
            ['timezone', parsed.data.timezone, 'general'],
            ['language', parsed.data.language, 'general'],
            ['log_level', parsed.data.log_level, 'system'],
            ['backup_retention_count', String(parsed.data.backup_retention_count), 'updates'],
        ];
        for (const [key, value, group] of updates) {
            const exists = await db.query(`SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [key]);
            if (exists.rows.length > 0) {
                await db.query(`UPDATE ${db.table('settings')} SET setting_value = ?, setting_group = ?, updated_at = ? WHERE setting_key = ?`, [value, group, now, key]);
            }
            else {
                await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`, [key, value, group, now]);
            }
        }
        await db.query(`UPDATE ${db.table('installations')} SET site_name = ?, site_url = ?, updated_at = ?`, [parsed.data.site_name, normalizedUrl, now]);
        const { invalidateSettingsCache, getOperatingMode } = await import('../enterprise/enterprise-context.js');
        invalidateSettingsCache();
        const mode = await getOperatingMode(ctx);
        if (mode === 'single_tenant') {
            await db.query(`UPDATE ${db.table('tenants')} SET name = ?, updated_at = ? WHERE tenant_id = 'tn_primary_001'`, [parsed.data.site_name, now]);
        }
        ctx.configStore.update({
            siteName: parsed.data.site_name,
            siteUrl: normalizedUrl,
            timezone: parsed.data.timezone,
            language: parsed.data.language,
            logLevel: parsed.data.log_level,
            backupRetentionCount: parsed.data.backup_retention_count,
        });
        ctx.logger.setLevel(parsed.data.log_level);
        await ctx.audit.log({
            eventType: 'settings.updated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Updated essential system settings',
            metadata: {
                siteName: parsed.data.site_name,
                timezone: parsed.data.timezone,
                logLevel: parsed.data.log_level,
                backupRetentionCount: parsed.data.backup_retention_count,
            },
        });
        return reply.redirect('/super-admin/settings?status=saved');
    });
}
