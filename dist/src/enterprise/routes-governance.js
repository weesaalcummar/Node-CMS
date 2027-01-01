import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PRODUCT_NAME } from '../core/constants.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp, verifyCsrfToken } from '../middleware/security.js';
import { formatBytes } from '../utilities/format.js';
import { DEFAULT_APP_ID, PRIMARY_TENANT_ID } from './bootstrap.js';
import { cleanupTenantFavicons, convertAndStoreFaviconVariants, readFaviconVariant } from './favicon-service.js';
import { readOrGenerateVariant } from './image-optimizer.js';
import { assertTenantAccess, buildEnterpriseViewData, invalidateBrandingCache, requireSuperAdmin, } from './enterprise-context.js';
import { APPROVED_CATALOG_MANIFESTS, MANDATORY_CMS_SERVICES, registerPluginCapabilities, setPluginOperationsStatus, } from './plugin-sdk.js';
import { validatePluginCompliance } from './plugin-validator.js';
import { getLoadedCompiledPlugins } from './plugin-runtime.js';
import { assertPluginIdAllowed, checkDependentsBlockingAction, checkPluginDependencies, computePermissionDiff, disableAllPlugins, purgePluginData, readInstalledManifest, removeTenantPluginAssignment, reverifyAllInstalled, verifyInstalledPackage, withPluginOperationLock, } from './plugin-hardening.js';
import { buildPermissionCatalog, DEFAULT_PLUGIN_ROLES, getRolePluginPermissionsMap, resetRolePluginPermissions, setRolePluginPermissions, } from './plugin-permissions.js';
import { PluginManifestSchema } from './plugin-package-service.js';
import { resolveConfinedPath } from '../utilities/fs-safe.js';
import { assignUserRoleAndTenant, createCustomRole, deleteCustomRole, getRolePermissionsMap, requirePermission, updateRolePermissions, } from './rbac-service.js';
import { isSafeWebhookTargetUrl } from './webhook-service.js';
import { BRANDING_SLOT_MAP } from './media-service.js';
const EXT_TO_MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
};
export function registerGovernanceRoutes(app, ctx) {
    // ===== PLUGIN CENTER (Enterprise Compiled Plugin Center + Governance) =====
    app.get('/super-admin/plugins', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const query = req.query;
        const tab = String(query.tab || 'overview');
        const [enterprise, pluginsRes, reportsRes, opsRes, auditsRes, trustedPublishers, pluginHistory, tenantsRes, assignmentsRes, pluginOperationsRes] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT * FROM ${db.table('plugins')} ORDER BY id DESC`),
            db.query(`SELECT * FROM ${db.table('plugin_compliance_reports')} ORDER BY id DESC LIMIT 30`),
            db.query(`SELECT * FROM ${db.table('api_operations')} WHERE plugin_id <> 'baskethunt-core' ORDER BY id DESC`),
            db.query(`SELECT * FROM ${db.table('audit_logs')} WHERE event_type LIKE 'plugin.%' ORDER BY id DESC LIMIT 30`),
            ctx.pluginPackages.listPublishers().catch(() => []),
            ctx.pluginPackages.listInstallHistory(undefined, 50).catch(() => []),
            db.query(`SELECT tenant_id, name, slug, status FROM ${db.table('tenants')} WHERE status <> 'retired' ORDER BY name ASC`),
            db.query(`SELECT tenant_id, plugin_id, enabled, assigned_by, updated_at FROM ${db.table('tenant_plugins')} ORDER BY updated_at DESC`).catch(() => ({ rows: [] })),
            db.query(`SELECT * FROM ${db.table('plugin_operations')} ORDER BY id DESC LIMIT 30`).catch(() => ({ rows: [] })),
        ]);
        // Enumerate installed compiled plugins from persistent storage outside CMS releases
        const storage = ctx.pluginPackages.getStoragePaths();
        const runtimeMap = new Map(getLoadedCompiledPlugins().map((r) => [r.pluginId, r]));
        const compiledPlugins = [];
        if (fs.existsSync(storage.installedDir)) {
            for (const entry of fs.readdirSync(storage.installedDir, { withFileTypes: true })) {
                if (!entry.isDirectory())
                    continue;
                const ptr = ctx.pluginPackages.getPluginPointer(entry.name);
                if (!ptr)
                    continue;
                const manifest = readInstalledManifest(ctx.pluginPackages, entry.name, ptr.activeVersion) || undefined;
                const rt = runtimeMap.get(entry.name);
                compiledPlugins.push({
                    ...ptr,
                    manifest,
                    runtimeStatus: rt ? rt.status : ptr.status === 'active' ? 'pending_restart' : ptr.status,
                    runtimeError: rt?.error,
                    loadedAt: rt?.loadedAt,
                    initDurationMs: rt?.initDurationMs,
                    menuCount: rt?.menus.length || 0,
                });
            }
        }
        const pluginStats = {
            total: compiledPlugins.length,
            active: compiledPlugins.filter((p) => p.status === 'active').length,
            inactive: compiledPlugins.filter((p) => p.status === 'disabled' || p.status === 'inactive' || p.status === 'installed').length,
            failed: compiledPlugins.filter((p) => p.status === 'failed').length,
            pendingRestart: compiledPlugins.filter((p) => p.status === 'pending_restart' || p.runtimeStatus === 'pending_restart').length,
        };
        // Load staged package preview if administrator just uploaded a verified ZIP
        let stagedPreview = null;
        if (query.staged && /^plg_stg_[a-f0-9]{16}$/.test(query.staged)) {
            try {
                const sDir = resolveConfinedPath(storage.stagingDir, query.staged);
                const mfPath = path.join(sDir, 'plugin.json');
                const sigPath = path.join(sDir, 'signature.json');
                if (fs.existsSync(mfPath)) {
                    const manifest = PluginManifestSchema.parse(JSON.parse(fs.readFileSync(mfPath, 'utf8')));
                    const sig = fs.existsSync(sigPath)
                        ? JSON.parse(fs.readFileSync(sigPath, 'utf8'))
                        : {
                            algorithm: 'ed25519',
                            publisherId: manifest.publisherId,
                            keyId: 'unsigned',
                            signedAt: new Date().toISOString(),
                            signatureBase64: '',
                        };
                    const existing = ctx.pluginPackages.getPluginPointer(manifest.pluginId);
                    const existingMf = existing ? readInstalledManifest(ctx.pluginPackages, manifest.pluginId, existing.activeVersion) : null;
                    stagedPreview = {
                        stagedId: query.staged,
                        manifest,
                        sig,
                        existingVersion: existing?.activeVersion || null,
                        permissionDiff: existingMf ? computePermissionDiff(existingMf.permissions, manifest.permissions) : null,
                    };
                }
            }
            catch {
                stagedPreview = null;
            }
        }
        const approvedCatalog = Object.values(APPROVED_CATALOG_MANIFESTS);
        // Load granular plugin permission matrix state
        const permPluginId = String(query.perm_plugin || compiledPlugins[0]?.pluginId || '');
        const permTenantId = String(query.perm_tenant || tenantsRes.rows[0]?.tenant_id || '');
        const permRole = String(query.perm_role || 'tenant_admin');
        const selectedPermMf = permPluginId ? compiledPlugins.find((p) => p.pluginId === permPluginId)?.manifest : undefined;
        const permCatalog = buildPermissionCatalog(selectedPermMf?.permissions || []);
        const permGranted = permPluginId && permTenantId && permRole
            ? await getRolePluginPermissionsMap(db, permTenantId, permPluginId, permRole).catch(() => ({}))
            : {};
        return reply.view('enterprise/plugins.njk', {
            title: `Plugin Center · ${PRODUCT_NAME}`,
            activeNav: 'plugins',
            session: req.cmsSession,
            ...enterprise,
            tab,
            plugins: pluginsRes.rows,
            compiledPlugins,
            pluginStats,
            trustedPublishers,
            pluginHistory,
            pluginOperations: pluginOperationsRes.rows,
            tenantsList: tenantsRes.rows,
            tenantAssignments: assignmentsRes.rows,
            stagedPreview,
            permPluginId,
            permTenantId,
            permRole,
            permRoles: DEFAULT_PLUGIN_ROLES,
            permCatalog,
            permGranted,
            bootTime: ctx.bootTime,
            safeMode: process.env.BH_SAFE_MODE === 'true',
            reports: reportsRes.rows.map((r) => {
                let violations = [];
                try {
                    violations = JSON.parse(String(r.violations_json || '[]'));
                }
                catch { }
                return { ...r, violations };
            }),
            pluginOps: opsRes.rows,
            pluginAudits: auditsRes.rows,
            approvedCatalog,
            mandatoryServices: MANDATORY_CMS_SERVICES,
            notice: query.status ? `Plugin Center: ${query.status.replace(/_/g, ' ')}.` : null,
            error: query.error || null,
        });
    });
    // ===== TRUSTED PLUGIN PUBLISHERS (Separate from CMS Core Release Trust) =====
    app.post('/super-admin/plugins/publishers/add', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const body = (req.body || {});
        requireValidCsrf(req, session.csrfToken);
        try {
            const pub = await ctx.pluginPackages.trustPublisher({
                publisherId: String(body.publisher_id || ''),
                displayName: String(body.display_name || ''),
                publicKeyPem: String(body.public_key_pem || ''),
                actorEmail: session.email,
            });
            await ctx.audit.log({
                eventType: 'plugin.publisher_trusted',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Trusted plugin publisher ${pub.publisher_id} (${pub.key_id})`,
            });
            return reply.redirect('/super-admin/plugins?tab=publishers&status=publisher_trusted');
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=publishers&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/publishers/:keyId/revoke', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const body = (req.body || {});
        requireValidCsrf(req, session.csrfToken);
        const { keyId } = req.params;
        const reason = String(body.reason || 'Revoked by Super Admin');
        try {
            const ok = await ctx.pluginPackages.revokePublisher(keyId, reason, session.email);
            await ctx.audit.log({
                eventType: 'plugin.publisher_revoked',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Revoked plugin publisher key ${keyId}: ${reason}`,
            });
            return reply.redirect(`/super-admin/plugins?tab=publishers&status=${ok ? 'publisher_revoked' : 'publisher_not_found'}`);
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=publishers&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    // ===== COMPILED PLUGIN ZIP UPLOAD, VERIFY & STAGED INSTALL =====
    app.post('/super-admin/plugins/package/upload', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const tmpZipPath = path.join(os.tmpdir(), `bh-plg-upload-${crypto.randomBytes(8).toString('hex')}.zip`);
        let receivedFile = false;
        let csrfField = String(req.headers['x-csrf-token'] || '');
        try {
            const parts = req.parts();
            for await (const part of parts) {
                if (part.type === 'file') {
                    if (!part.filename || !part.filename.toLowerCase().endsWith('.zip')) {
                        part.file.resume();
                        throw new Error('Only compiled .zip plugin packages are accepted.');
                    }
                    const writeStream = fs.createWriteStream(tmpZipPath, { mode: 0o600 });
                    await new Promise((resolve, reject) => {
                        part.file.pipe(writeStream);
                        part.file.on('error', reject);
                        writeStream.on('error', reject);
                        writeStream.on('finish', resolve);
                    });
                    receivedFile = true;
                }
                else if (part.fieldname === '_csrf') {
                    csrfField = String(part.value || '');
                }
            }
            if (!verifyCsrfToken(session.csrfToken, csrfField)) {
                throw new Error('Invalid CSRF token. Please reload the Plugin Center page and try again.');
            }
            if (!receivedFile) {
                throw new Error('No plugin ZIP file was uploaded.');
            }
            const staged = await ctx.pluginPackages.verifyAndStageZip(tmpZipPath);
            assertPluginIdAllowed(staged.manifest.pluginId);
            const depCheck = checkPluginDependencies(ctx.pluginPackages, staged.manifest);
            if (!depCheck.ok) {
                throw new Error(`Dependency check failed: ${depCheck.errors.join(' ')}`);
            }
            await ctx.audit.log({
                eventType: 'plugin.package_verified',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Verified & staged compiled plugin ${staged.manifest.pluginId} v${staged.manifest.version} (${staged.fileCount} files, key ${staged.keyId})`,
            });
            return reply.redirect(`/super-admin/plugins?tab=upload&staged=${encodeURIComponent(staged.stagedId)}&status=package_verified_awaiting_confirmation`);
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=upload&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
        finally {
            if (fs.existsSync(tmpZipPath)) {
                try {
                    fs.unlinkSync(tmpZipPath);
                }
                catch { }
            }
        }
    });
    app.post('/super-admin/plugins/package/install', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const body = (req.body || {});
        requireValidCsrf(req, session.csrfToken);
        if (body.confirm_install !== 'yes') {
            return reply.redirect('/super-admin/plugins?tab=upload&error=' + encodeURIComponent('Administrator confirmation is required to install a compiled plugin.'));
        }
        try {
            const stagedId = String(body.staged_id || '');
            const db = ctx.dbManager.get();
            // Check permission escalation before upgrade
            const sDir = resolveConfinedPath(ctx.pluginPackages.getStoragePaths().stagingDir, stagedId);
            const mfPath = path.join(sDir, 'plugin.json');
            if (fs.existsSync(mfPath)) {
                const nextMf = PluginManifestSchema.parse(JSON.parse(fs.readFileSync(mfPath, 'utf8')));
                const existing = ctx.pluginPackages.getPluginPointer(nextMf.pluginId);
                if (existing) {
                    const prevMf = readInstalledManifest(ctx.pluginPackages, nextMf.pluginId, existing.activeVersion);
                    const diff = prevMf ? computePermissionDiff(prevMf.permissions, nextMf.permissions) : { added: [] };
                    if (diff.added.length > 0 && body.confirm_new_permissions !== 'yes') {
                        return reply.redirect(`/super-admin/plugins?tab=upload&staged=${encodeURIComponent(stagedId)}&error=${encodeURIComponent(`This upgrade requests new permission(s): ${diff.added.join(', ')}. Explicit approval is required.`)}`);
                    }
                }
            }
            const { pointer, action } = await withPluginOperationLock(db, stagedId, 'install', session.email, () => ctx.pluginPackages.installStagedPackage({
                stagedId,
                actorEmail: session.email,
            }));
            await ctx.audit.log({
                eventType: `plugin.package_${action}`,
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `${action === 'update' ? 'Updated' : 'Installed'} compiled plugin ${pointer.pluginId} v${pointer.activeVersion} (auto-reload triggered)`,
            });
            // Automatically reload application via supervisor when running supervised
            // so no manual CMS restart is needed and the browser finishes loading cleanly.
            // Multi-step browser test harnesses that explicitly test restart cycles opt out
            // via BH_DISABLE_PLUGIN_AUTO_RELOAD=true.
            if ((process.env.BH_POINTER_FILE || process.env.BH_RELEASE_DIR) &&
                process.env.BH_DISABLE_PLUGIN_AUTO_RELOAD !== 'true') {
                const reloadTimer = setTimeout(() => {
                    try {
                        ctx.releaseManager.requestApplicationReload(`Plugin ${pointer.pluginId} v${pointer.activeVersion} ${action}ed`);
                    }
                    catch {
                        // Non-fatal: supervisor will pick up on next restart
                    }
                }, 3000);
                reloadTimer.unref?.();
            }
            return reply.redirect(`/super-admin/plugins?tab=installed&status=compiled_plugin_${action}ed`);
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=upload&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/package/:pluginId/activate', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { pluginId } = req.params;
        try {
            const ptr = await withPluginOperationLock(ctx.dbManager.get(), pluginId, 'activate', session.email, async () => {
                const check = await verifyInstalledPackage(ctx.pluginPackages, ctx.dbManager.get(), pluginId);
                if (!check.ok) {
                    throw new Error(`Cannot activate plugin "${pluginId}": ${check.error}`);
                }
                return await ctx.pluginPackages.setPluginStatus(pluginId, 'active', session.email);
            });
            await ctx.audit.log({
                eventType: 'plugin.package_activated',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Activated compiled plugin ${pluginId} v${ptr.activeVersion} (restart required to load routes)`,
            });
            return reply.redirect('/super-admin/plugins?tab=installed&status=plugin_activated_restart_to_load');
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=installed&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/package/:pluginId/deactivate', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { pluginId } = req.params;
        try {
            const blockers = checkDependentsBlockingAction(ctx.pluginPackages, pluginId);
            if (blockers.length > 0) {
                throw new Error(`Cannot deactivate "${pluginId}" while active plugin(s) depend on it: ${blockers.join(', ')}.`);
            }
            await withPluginOperationLock(ctx.dbManager.get(), pluginId, 'deactivate', session.email, () => ctx.pluginPackages.setPluginStatus(pluginId, 'disabled', session.email));
            await ctx.audit.log({
                eventType: 'plugin.package_deactivated',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Deactivated compiled plugin ${pluginId} (restart required to unload routes)`,
            });
            return reply.redirect('/super-admin/plugins?tab=installed&status=plugin_deactivated_restart_to_unload');
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=installed&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/package/:pluginId/rollback', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { pluginId } = req.params;
        try {
            const ptr = await withPluginOperationLock(ctx.dbManager.get(), pluginId, 'rollback', session.email, () => ctx.pluginPackages.rollbackPlugin(pluginId, session.email));
            await ctx.audit.log({
                eventType: 'plugin.package_rolled_back',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Rolled back compiled plugin ${pluginId} to v${ptr.activeVersion}`,
            });
            return reply.redirect('/super-admin/plugins?tab=installed&status=plugin_rolled_back_restart_to_apply');
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=installed&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/package/:pluginId/uninstall', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { pluginId } = req.params;
        try {
            const blockers = checkDependentsBlockingAction(ctx.pluginPackages, pluginId);
            if (blockers.length > 0) {
                throw new Error(`Cannot uninstall "${pluginId}" while active plugin(s) depend on it: ${blockers.join(', ')}.`);
            }
            await withPluginOperationLock(ctx.dbManager.get(), pluginId, 'uninstall', session.email, () => ctx.pluginPackages.uninstallPlugin(pluginId, session.email));
            await ctx.audit.log({
                eventType: 'plugin.package_uninstalled',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Uninstalled compiled plugin ${pluginId} (tenant database tables preserved by default)`,
            });
            return reply.redirect('/super-admin/plugins?tab=installed&status=plugin_uninstalled');
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=installed&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/package/purge-data', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const body = (req.body || {});
        requireValidCsrf(req, session.csrfToken);
        const pluginId = String(body.plugin_id || '').trim();
        const confirmation = String(body.confirm_phrase || '');
        try {
            if (!/^[a-z][a-z0-9-]{2,63}$/.test(pluginId)) {
                throw new Error('Invalid plugin ID.');
            }
            const res = await purgePluginData(ctx.dbManager.get(), pluginId, confirmation, session.email);
            await ctx.audit.log({
                eventType: 'plugin.data_purged',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Permanently purged plugin data for ${pluginId} (${res.droppedTables.length} table(s) dropped)`,
            });
            return reply.redirect(`/super-admin/plugins?tab=installed&status=plugin_data_purged`);
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=installed&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/package/:pluginId/assign-tenant', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const body = (req.body || {});
        requireValidCsrf(req, session.csrfToken);
        const { pluginId } = req.params;
        const tenantId = String(body.tenant_id || '');
        const enabled = body.enabled !== 'false';
        try {
            await ctx.pluginPackages.assignPluginToTenant({ tenantId, pluginId, enabled, actorEmail: session.email });
            await ctx.audit.log({
                eventType: 'plugin.tenant_assignment_updated',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `${enabled ? 'Enabled' : 'Disabled'} plugin ${pluginId} for tenant ${tenantId}`,
            });
            return reply.redirect('/super-admin/plugins?tab=assignments&status=tenant_assignment_saved');
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=assignments&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/package/:pluginId/remove-tenant', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const body = (req.body || {});
        requireValidCsrf(req, session.csrfToken);
        const { pluginId } = req.params;
        const tenantId = String(body.tenant_id || '');
        try {
            await removeTenantPluginAssignment(ctx.dbManager.get(), tenantId, pluginId);
            await ctx.audit.log({
                eventType: 'plugin.tenant_assignment_removed',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Removed tenant assignment for plugin ${pluginId} on tenant ${tenantId}`,
            });
            return reply.redirect('/super-admin/plugins?tab=assignments&status=tenant_assignment_removed');
        }
        catch (err) {
            return reply.redirect('/super-admin/plugins?tab=assignments&error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
        }
    });
    app.post('/super-admin/plugins/package/:pluginId/reverify', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { pluginId } = req.params;
        const result = await verifyInstalledPackage(ctx.pluginPackages, ctx.dbManager.get(), pluginId);
        await ctx.audit.log({
            eventType: 'plugin.package_reverified',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: result.ok
                ? `Re-verified plugin ${pluginId} v${result.version} (${result.fileCount} files OK)`
                : `Integrity check failed for plugin ${pluginId}: ${result.error}`,
        });
        if (!result.ok) {
            return reply.redirect('/super-admin/plugins?tab=installed&error=' + encodeURIComponent(`Verification failed for ${pluginId}: ${result.error}`));
        }
        return reply.redirect('/super-admin/plugins?tab=installed&status=package_integrity_verified');
    });
    app.post('/super-admin/plugins/disable-all', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const disabled = await disableAllPlugins(ctx.pluginPackages, session.email);
        await ctx.audit.log({
            eventType: 'plugin.safe_mode_disable_all',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Disabled ${disabled.length} compiled plugin(s) for Safe Mode recovery`,
        });
        return reply.redirect('/super-admin/plugins?tab=installed&status=all_plugins_disabled_restart_to_apply');
    });
    app.post('/super-admin/plugins/reverify-all', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const results = await reverifyAllInstalled(ctx.pluginPackages, ctx.dbManager.get());
        const failed = results.filter((r) => !r.ok);
        if (failed.length > 0) {
            return reply.redirect('/super-admin/plugins?tab=installed&error=' +
                encodeURIComponent(`${failed.length} plugin(s) failed verification: ${failed.map((f) => f.pluginId).join(', ')}`));
        }
        return reply.redirect('/super-admin/plugins?tab=installed&status=all_packages_verified');
    });
    // ===== GRANULAR PLUGIN PERMISSIONS (Server-side Deny-by-Default) =====
    app.post('/super-admin/plugins/permissions/save', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const body = (req.body || {});
        requireValidCsrf(req, session.csrfToken);
        const pluginId = String(body.plugin_id || '').trim();
        const tenantId = String(body.tenant_id || '').trim();
        const roleName = String(body.role_name || '').trim();
        const rawPerms = body.permissions;
        const allowedCodes = Array.isArray(rawPerms) ? rawPerms.map(String) : rawPerms ? [String(rawPerms)] : [];
        const allCodes = String(body.all_codes || '').split(',').map((s) => s.trim()).filter(Boolean);
        const redir = `/super-admin/plugins?tab=permissions&perm_plugin=${encodeURIComponent(pluginId)}&perm_tenant=${encodeURIComponent(tenantId)}&perm_role=${encodeURIComponent(roleName)}`;
        try {
            await setRolePluginPermissions(ctx.dbManager.get(), {
                tenantId,
                pluginId,
                roleName,
                allowedCodes,
                allCodes,
                actorEmail: session.email,
            });
            await ctx.audit.log({
                eventType: 'plugin.permissions_updated',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Updated permissions for plugin ${pluginId}, tenant ${tenantId}, role ${roleName} (${allowedCodes.length} granted)`,
            });
            return reply.redirect(`${redir}&status=permissions_saved`);
        }
        catch (err) {
            return reply.redirect(`${redir}&error=${encodeURIComponent(err instanceof Error ? err.message : String(err))}`);
        }
    });
    app.post('/super-admin/plugins/permissions/reset', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const body = (req.body || {});
        requireValidCsrf(req, session.csrfToken);
        const pluginId = String(body.plugin_id || '').trim();
        const tenantId = String(body.tenant_id || '').trim();
        const roleName = String(body.role_name || '').trim();
        const redir = `/super-admin/plugins?tab=permissions&perm_plugin=${encodeURIComponent(pluginId)}&perm_tenant=${encodeURIComponent(tenantId)}&perm_role=${encodeURIComponent(roleName)}`;
        try {
            await resetRolePluginPermissions(ctx.dbManager.get(), tenantId, pluginId, roleName);
            await ctx.audit.log({
                eventType: 'plugin.permissions_reset',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Reset permissions to deny-by-default for plugin ${pluginId}, tenant ${tenantId}, role ${roleName}`,
            });
            return reply.redirect(`${redir}&status=permissions_reset_to_defaults`);
        }
        catch (err) {
            return reply.redirect(`${redir}&error=${encodeURIComponent(err instanceof Error ? err.message : String(err))}`);
        }
    });
    app.post('/super-admin/plugins/restart', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        await ctx.audit.log({
            eventType: 'plugin.application_restart_requested',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Requested application-specific restart from Plugin Center`,
        });
        ctx.releaseManager.requestApplicationReload('plugin-center-lifecycle-change');
        return reply.redirect('/super-admin/plugins?tab=installed&status=restart_signal_issued');
    });
    app.post('/super-admin/plugins/validate-install', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        let manifest;
        try {
            manifest = body.manifest_json
                ? JSON.parse(body.manifest_json)
                : {
                    pluginId: String(body.plugin_id || '').trim(),
                    name: String(body.name || '').trim(),
                    version: String(body.version || '1.0.0').trim(),
                    author: String(body.author || 'BasketHunt').trim(),
                    description: String(body.description || '').trim(),
                    servicesUsed: String(body.services_used || '').split(',').map((s) => s.trim()).filter(Boolean),
                    permissions: String(body.permissions || '').split(',').map((s) => s.trim()).filter(Boolean),
                    sourceSnippet: String(body.source_snippet || ''),
                };
        }
        catch {
            return reply.redirect('/super-admin/plugins?tab=upload&error=' + encodeURIComponent('Invalid JSON in plugin manifest.'));
        }
        const result = validatePluginCompliance(manifest);
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        const reportId = `pcr_${crypto.randomBytes(6).toString('hex')}`;
        await db.query(`INSERT INTO ${db.table('plugin_compliance_reports')}
        (report_id, plugin_id, version, outcome, violations_json, warnings_json, remediation, checked_by, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            reportId,
            manifest.pluginId || 'unknown',
            manifest.version || '0.0.0',
            result.outcome,
            JSON.stringify(result.violations),
            JSON.stringify(result.warnings),
            result.remediationSummary,
            session.email,
            now,
        ]);
        if (!result.passed) {
            await ctx.audit.log({
                eventType: 'plugin.rejected',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Rejected non-compliant plugin ${manifest.pluginId || 'unknown'}: ${result.violations[0]?.rule}`,
            });
            return reply.redirect('/super-admin/plugins?tab=compliance&error=' + encodeURIComponent(result.remediationSummary));
        }
        const exists = await db.query(`SELECT plugin_id FROM ${db.table('plugins')} WHERE plugin_id = ? LIMIT 1`, [manifest.pluginId]);
        if (exists.rows.length > 0) {
            await db.query(`UPDATE ${db.table('plugins')}
            SET name = ?, version = ?, description = ?, status = 'active', compliance_status = 'verified',
                permissions_json = ?, services_used_json = ?, manifest_json = ?, updated_at = ?
          WHERE plugin_id = ?`, [
                manifest.name,
                manifest.version,
                manifest.description || null,
                JSON.stringify(manifest.permissions || []),
                JSON.stringify(manifest.servicesUsed || []),
                JSON.stringify(manifest),
                now,
                manifest.pluginId,
            ]);
        }
        else {
            await db.query(`INSERT INTO ${db.table('plugins')}
          (plugin_id, name, version, description, status, compliance_status, requires_restart, permissions_json, api_capabilities_json, services_used_json, manifest_json, installed_by, installed_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 'verified', ?, ?, ?, ?, ?, ?, ?, ?)`, [
                manifest.pluginId,
                manifest.name,
                manifest.version,
                manifest.description || null,
                manifest.requiresRestart ? 1 : 0,
                JSON.stringify(manifest.permissions || []),
                JSON.stringify(manifest.apiCapabilities || []),
                JSON.stringify(manifest.servicesUsed || []),
                JSON.stringify(manifest),
                session.email,
                now,
                now,
            ]);
        }
        await registerPluginCapabilities(ctx, manifest, true);
        await ctx.audit.log({
            eventType: 'plugin.installed',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Installed verified BasketHunt plugin ${manifest.name} v${manifest.version}`,
        });
        return reply.redirect('/super-admin/plugins?tab=installed&status=plugin_installed_and_verified');
    });
    app.post('/super-admin/plugins/catalog/install', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const pluginId = String((req.body || {}).plugin_id || '').trim();
        const manifest = APPROVED_CATALOG_MANIFESTS[pluginId];
        if (!manifest) {
            return reply.redirect('/super-admin/plugins?tab=catalog&error=' + encodeURIComponent('Unknown approved catalog package.'));
        }
        const result = validatePluginCompliance(manifest);
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        await db.query(`INSERT INTO ${db.table('plugin_compliance_reports')}
        (report_id, plugin_id, version, outcome, violations_json, warnings_json, remediation, checked_by, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            `pcr_${crypto.randomBytes(6).toString('hex')}`,
            manifest.pluginId,
            manifest.version,
            result.outcome,
            JSON.stringify(result.violations),
            JSON.stringify(result.warnings),
            result.remediationSummary,
            session.email,
            now,
        ]);
        if (!result.passed) {
            return reply.redirect('/super-admin/plugins?tab=compliance&error=' + encodeURIComponent(result.remediationSummary));
        }
        const exists = await db.query(`SELECT plugin_id FROM ${db.table('plugins')} WHERE plugin_id = ? LIMIT 1`, [manifest.pluginId]);
        if (exists.rows.length > 0) {
            await db.query(`UPDATE ${db.table('plugins')}
            SET name = ?, version = ?, description = ?, status = 'active', compliance_status = 'verified',
                permissions_json = ?, api_capabilities_json = ?, services_used_json = ?, manifest_json = ?, updated_at = ?
          WHERE plugin_id = ?`, [
                manifest.name,
                manifest.version,
                manifest.description || null,
                JSON.stringify(manifest.permissions || []),
                JSON.stringify(manifest.apiCapabilities || []),
                JSON.stringify(manifest.servicesUsed || []),
                JSON.stringify(manifest),
                now,
                manifest.pluginId,
            ]);
        }
        else {
            await db.query(`INSERT INTO ${db.table('plugins')}
          (plugin_id, name, version, description, status, compliance_status, requires_restart, permissions_json, api_capabilities_json, services_used_json, manifest_json, installed_by, installed_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 'verified', ?, ?, ?, ?, ?, ?, ?, ?)`, [
                manifest.pluginId,
                manifest.name,
                manifest.version,
                manifest.description || null,
                manifest.requiresRestart ? 1 : 0,
                JSON.stringify(manifest.permissions || []),
                JSON.stringify(manifest.apiCapabilities || []),
                JSON.stringify(manifest.servicesUsed || []),
                JSON.stringify(manifest),
                session.email,
                now,
                now,
            ]);
        }
        const capStats = await registerPluginCapabilities(ctx, manifest, true);
        await ctx.audit.log({
            eventType: 'plugin.installed',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Installed approved plugin ${manifest.name} v${manifest.version} (${capStats.operationsRegistered} API op(s))`,
        });
        return reply.redirect('/super-admin/plugins?tab=installed&status=catalog_plugin_installed');
    });
    app.post('/super-admin/plugins/:pluginId/toggle', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { pluginId } = req.params;
        const status = String((req.body || {}).status || 'inactive');
        if (!['active', 'inactive'].includes(status))
            return reply.redirect('/super-admin/plugins?tab=installed');
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('plugins')} SET status = ?, updated_at = ? WHERE plugin_id = ?`, [status, new Date().toISOString(), pluginId]);
        await setPluginOperationsStatus(ctx, pluginId, status === 'active');
        await ctx.audit.log({
            eventType: `plugin.${status}`,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Set plugin ${pluginId} status to ${status}`,
        });
        return reply.redirect('/super-admin/plugins?tab=installed&status=plugin_updated');
    });
    // ===== THEME CENTER (Permanent built-in, Super Admin only) =====
    app.get('/super-admin/themes', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const [enterprise, themesRes] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT * FROM ${db.table('themes')} ORDER BY is_default DESC, name ASC`),
        ]);
        const query = req.query;
        return reply.view('enterprise/themes.njk', {
            title: `Theme Center · ${PRODUCT_NAME}`,
            activeNav: 'themes',
            session: req.cmsSession,
            ...enterprise,
            themes: themesRes.rows,
            notice: query.status ? 'Theme library updated.' : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/themes/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const name = String(body.name || '').trim();
        const slug = String(body.slug || name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
        if (!name || !slug)
            return reply.redirect('/super-admin/themes?error=' + encodeURIComponent('Theme name and slug are required.'));
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        await db.query(`INSERT INTO ${db.table('themes')} (slug, name, version, status, is_default, allowed_tokens_json, description, created_at, updated_at)
       VALUES (?, ?, ?, 'published', 0, ?, ?, ?, ?)`, [slug, name, String(body.version || '1.0.0'), JSON.stringify({ primary_color: body.primary_color || '#FF6B00', accent_color: body.accent_color || '#111318', editableFields: ['primary_color', 'accent_color', 'logo'] }), String(body.description || ''), now, now]);
        await ctx.audit.log({
            eventType: 'theme.published',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Published approved theme ${name} (${slug})`,
        });
        return reply.redirect('/super-admin/themes?status=created');
    });
    // ===== DESIGN & BRANDING CENTER (colors & custom header/collapse/favicon logos — no fonts/layout/custom domains) =====
    app.get('/super-admin/design', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const [enterprise, themesRes] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT slug, name, version FROM ${db.table('themes')} WHERE status = 'published' ORDER BY is_default DESC, name ASC`),
        ]);
        const query = req.query;
        const notices = {
            saved: 'Tenant colors and theme selection saved (isolated to active organization).',
            asset_uploaded: 'Branding logo/icon uploaded and applied cleanly.',
            asset_reset: 'Branding asset reset to platform default.',
        };
        return reply.view('enterprise/design.njk', {
            title: `Design & Branding · ${PRODUCT_NAME}`,
            activeNav: 'design',
            session: req.cmsSession,
            ...enterprise,
            themes: themesRes.rows,
            notice: query.status ? (notices[query.status] || 'Branding updated.') : null,
            error: query.error || null,
        });
    });
    for (const prefix of ['/super-admin/design', '/admin/branding'])
        app.post(prefix + '/save', async (req, reply) => {
            if (!requireAuth(req, reply, ctx))
                return;
            const session = req.cmsSession;
            requireValidCsrf(req, session.csrfToken);
            const enterprise = await buildEnterpriseViewData(req, ctx);
            const tenantId = enterprise.activeTenant.tenant_id;
            const rawRedirect = (req.body || {}).redirect_to;
            const backTo = session.role === 'super_admin' && rawRedirect !== '/admin/branding' ? '/super-admin/design' : '/admin/branding';
            if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
                return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
            }
            if (session.role !== 'super_admin' && !(await requirePermission(req, reply, ctx, 'tenant:branding:edit', tenantId))) {
                return;
            }
            const body = (req.body || {});
            const primary = /^#[0-9a-fA-F]{6}$/.test(String(body.primary_color || '')) ? String(body.primary_color) : '#FF6B00';
            const accent = /^#[0-9a-fA-F]{6}$/.test(String(body.accent_color || '')) ? String(body.accent_color) : '#111318';
            const themeSlug = String(body.theme_slug || 'baskethunt-enterprise').trim();
            const db = ctx.dbManager.get();
            const now = new Date().toISOString();
            const exists = await db.query(`SELECT id FROM ${db.table('tenant_branding')} WHERE tenant_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1`, [tenantId]);
            if (exists.rows[0]) {
                await db.query(`UPDATE ${db.table('tenant_branding')} SET theme_slug = ?, primary_color = ?, accent_color = ?, updated_by = ?, updated_at = ? WHERE id = ?`, [themeSlug, primary, accent, session.email, now, exists.rows[0].id]);
            }
            else {
                await db.query(`INSERT INTO ${db.table('tenant_branding')} (tenant_id, app_id, theme_slug, primary_color, accent_color, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`, [tenantId, DEFAULT_APP_ID, themeSlug, primary, accent, session.email, now]);
            }
            invalidateBrandingCache(tenantId);
            await ctx.audit.log({
                eventType: 'branding.updated',
                tenantId,
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Updated permitted theme colors for ${enterprise.activeTenant.name}`,
            });
            return reply.redirect(`${backTo}?status=saved`);
        });
    // Upload custom header logo, collapsed sidebar icon, or site favicon via Central Media Management
    for (const prefix of ['/super-admin/design', '/admin/branding'])
        app.post(prefix + '/branding-asset', async (req, reply) => {
            if (!requireAuth(req, reply, ctx))
                return;
            const session = req.cmsSession;
            const query = req.query;
            const headerCsrf = req.headers['x-csrf-token'];
            const candidateCsrf = typeof headerCsrf === 'string' ? headerCsrf : query._csrf;
            const backTo = session.role === 'super_admin' && query.redirect_to !== '/admin/branding' ? '/super-admin/design' : '/admin/branding';
            if (!verifyCsrfToken(session.csrfToken, candidateCsrf)) {
                return reply.redirect(`${backTo}?error=` + encodeURIComponent('Invalid security token (CSRF).'));
            }
            const slot = String(query.slot || '').trim();
            const slotMeta = BRANDING_SLOT_MAP[slot];
            if (!slotMeta) {
                return reply.redirect(`${backTo}?error=` + encodeURIComponent('Unknown branding asset slot.'));
            }
            const enterprise = await buildEnterpriseViewData(req, ctx);
            const tenantId = enterprise.activeTenant.tenant_id;
            if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
                return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
            }
            if (session.role !== 'super_admin' && !(await requirePermission(req, reply, ctx, 'tenant:branding:edit', tenantId))) {
                return;
            }
            const part = await req.file({ limits: { fileSize: 2 * 1024 * 1024, files: 1 } });
            if (!part) {
                return reply.redirect(`${backTo}?error=` + encodeURIComponent('Select an image file to upload.'));
            }
            const fitMode = query.fit_mode === 'cover' || part.fields?.fit_mode && part.fields.fit_mode.value === 'cover' ? 'cover' : 'contain';
            const buf = await part.toBuffer();
            let mediaItem;
            try {
                mediaItem = await ctx.media.uploadMedia({
                    tenantId,
                    appId: DEFAULT_APP_ID,
                    ownerEmail: session.email,
                    originalName: part.filename || `${slot}.png`,
                    mimeType: part.mimetype || 'application/octet-stream',
                    buffer: buf,
                    visibility: 'private',
                    sourceContext: 'branding',
                    title: `${enterprise.activeTenant.name} ${slotMeta.label}`,
                });
                if (slot === 'favicon') {
                    await convertAndStoreFaviconVariants({
                        ctx,
                        tenantId,
                        fileId: mediaItem.file_id,
                        buffer: buf,
                        mimeType: mediaItem.mime_type,
                        fitMode,
                    });
                }
            }
            catch (err) {
                return reply.redirect(`${backTo}?error=` + encodeURIComponent(err instanceof Error ? err.message : 'Unable to upload branding asset.'));
            }
            const db = ctx.dbManager.get();
            const now = new Date().toISOString();
            const existing = await db.query(`SELECT id FROM ${db.table('tenant_branding')} WHERE tenant_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1`, [tenantId]);
            if (existing.rows[0]) {
                await db.query(`UPDATE ${db.table('tenant_branding')}
            SET ${slotMeta.refCol} = ?, ${slotMeta.fileIdCol} = ?, updated_by = ?, updated_at = ?
          WHERE id = ?`, [mediaItem.file_id, mediaItem.file_id, session.email, now, existing.rows[0].id]);
            }
            else {
                await db.query(`INSERT INTO ${db.table('tenant_branding')}
          (tenant_id, app_id, theme_slug, primary_color, accent_color, ${slotMeta.refCol}, ${slotMeta.fileIdCol}, updated_by, updated_at)
         VALUES (?, ?, 'baskethunt-enterprise', '#FF6B00', '#111318', ?, ?, ?, ?)`, [tenantId, DEFAULT_APP_ID, mediaItem.file_id, mediaItem.file_id, session.email, now]);
            }
            invalidateBrandingCache(tenantId);
            await ctx.audit.log({
                eventType: 'branding.asset_uploaded',
                tenantId,
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Uploaded custom ${slot} for ${enterprise.activeTenant.name} via Media Library (${mediaItem.file_id})`,
            });
            return reply.redirect(`${backTo}?status=asset_uploaded`);
        });
    for (const prefix of ['/super-admin/design', '/admin/branding'])
        app.post(prefix + '/branding-asset/reset', async (req, reply) => {
            if (!requireAuth(req, reply, ctx))
                return;
            const session = req.cmsSession;
            requireValidCsrf(req, session.csrfToken);
            const body = (req.body || {});
            const backTo = session.role === 'super_admin' && body.redirect_to !== '/admin/branding' ? '/super-admin/design' : '/admin/branding';
            const slot = String(body.slot || '').trim();
            const slotMeta = BRANDING_SLOT_MAP[slot];
            if (!slotMeta)
                return reply.redirect(`${backTo}?error=` + encodeURIComponent('Unknown branding slot.'));
            const enterprise = await buildEnterpriseViewData(req, ctx);
            const tenantId = enterprise.activeTenant.tenant_id;
            if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
                return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
            }
            if (session.role !== 'super_admin' && !(await requirePermission(req, reply, ctx, 'tenant:branding:edit', tenantId))) {
                return;
            }
            const db = ctx.dbManager.get();
            await db.query(`UPDATE ${db.table('tenant_branding')}
          SET ${slotMeta.refCol} = NULL, ${slotMeta.fileIdCol} = NULL, updated_by = ?, updated_at = ?
        WHERE tenant_id = ?`, [session.email, new Date().toISOString(), tenantId]);
            if (slot === 'favicon') {
                cleanupTenantFavicons(ctx, tenantId);
            }
            invalidateBrandingCache(tenantId);
            await ctx.audit.log({
                eventType: 'branding.asset_reset',
                tenantId,
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Reset ${slot} to default platform icon for ${enterprise.activeTenant.name}`,
            });
            return reply.redirect(`${backTo}?status=asset_reset`);
        });
    const serveTenantBrandingAsset = async (tenantId, slot, isPublicPrimary, reply, requestedSize, requestedVariant) => {
        const slotMeta = BRANDING_SLOT_MAP[slot];
        if (!slotMeta)
            return reply.code(404).send({ error: 'Branding slot not found.' });
        const db = ctx.dbManager.get();
        let assetRef = null;
        let fileIdRef = null;
        try {
            const res = await db.query(`SELECT ${slotMeta.refCol} AS asset_ref, ${slotMeta.fileIdCol} AS file_id
           FROM ${db.table('tenant_branding')}
          WHERE tenant_id = ?
          ORDER BY updated_at DESC, id DESC
          LIMIT 1`, [tenantId]);
            assetRef = res.rows[0]?.asset_ref ?? null;
            fileIdRef = res.rows[0]?.file_id ?? null;
        }
        catch {
            const res = await db.query(`SELECT ${slotMeta.refCol} AS asset_ref FROM ${db.table('tenant_branding')} WHERE tenant_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1`, [tenantId]);
            assetRef = res.rows[0]?.asset_ref ?? null;
        }
        const mediaFileId = fileIdRef || (assetRef && assetRef.startsWith('fil_') ? assetRef : null);
        if (slot === 'favicon' && mediaFileId) {
            const variant = readFaviconVariant(ctx, tenantId, mediaFileId, requestedSize);
            if (variant) {
                reply.header('X-Content-Type-Options', 'nosniff');
                reply.header('Cache-Control', isPublicPrimary ? 'public, no-cache' : 'private, no-cache');
                return reply.type(variant.mimeType).send(variant.buffer);
            }
        }
        if (mediaFileId) {
            const item = await ctx.media.getMediaItem(mediaFileId, tenantId);
            if (item) {
                if (requestedVariant && (slot === 'header_logo' || slot === 'collapse_logo')) {
                    const variantData = await readOrGenerateVariant(ctx, item.file_id, item.tenant_id, slot, item.mime_type);
                    if (variantData) {
                        reply.header('X-Content-Type-Options', 'nosniff');
                        reply.header('ETag', `"${variantData.etag}"`);
                        reply.header('Cache-Control', isPublicPrimary ? 'public, max-age=86400, must-revalidate' : 'private, max-age=86400, must-revalidate');
                        return reply.type(variantData.mimeType).send(variantData.buffer);
                    }
                }
                const content = await ctx.media.readMediaBytes(item);
                if (content) {
                    reply.header('X-Content-Type-Options', 'nosniff');
                    reply.header('Cache-Control', isPublicPrimary ? 'public, max-age=3600, must-revalidate' : 'private, max-age=3600, must-revalidate');
                    if (content.mimeType === 'image/svg+xml') {
                        reply.header('Content-Security-Policy', 'sandbox');
                    }
                    return reply.type(content.mimeType).send(content.buffer);
                }
            }
        }
        if (!assetRef)
            return reply.code(404).send({ error: 'Custom branding asset not set.' });
        const brandingRoot = path.resolve(ctx.paths.storageDir, 'branding', tenantId);
        const resolved = path.resolve(brandingRoot, path.basename(assetRef));
        if (!resolved.startsWith(brandingRoot + path.sep) || !fs.existsSync(resolved)) {
            return reply.code(404).send({ error: 'Branding asset file missing.' });
        }
        const ext = path.extname(resolved).toLowerCase();
        const mime = EXT_TO_MIME[ext] || 'application/octet-stream';
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Cache-Control', isPublicPrimary ? 'public, no-cache' : 'private, no-cache');
        if (mime === 'image/svg+xml') {
            reply.header('Content-Security-Policy', 'sandbox');
        }
        return reply.type(mime).send(fs.createReadStream(resolved));
    };
    // Public primary-installation branding only (for /login & unauthenticated shell; strictly locked to primary tenant)
    app.get('/branding/public/:slot', async (req, reply) => {
        if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
            return reply.code(404).send({ error: 'Branding asset unavailable.' });
        }
        const { slot } = req.params;
        const q = req.query;
        const size = Number(q.size || 0) || undefined;
        return serveTenantBrandingAsset(PRIMARY_TENANT_ID, slot, true, reply, size, q.variant);
    });
    app.get('/branding/assets/:tenantId/:slot', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        const { tenantId, slot } = req.params;
        if (!BRANDING_SLOT_MAP[slot]) {
            return reply.code(404).send({ error: 'Branding slot not found.' });
        }
        if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
            return reply.code(403).send({ error: 'Access denied for requested tenant branding asset.' });
        }
        const q = req.query;
        const size = Number(q.size || 0) || undefined;
        return serveTenantBrandingAsset(tenantId, slot, false, reply, size, q.variant);
    });
    // ===== SECURITY & RBAC =====
    app.get('/super-admin/security', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const query = req.query;
        const [enterprise, rolesRes, permsRes, sessionsRes, usersRes, rolePermissionsMap] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT * FROM ${db.table('roles')} ORDER BY is_system DESC, id ASC`),
            db.query(`SELECT * FROM ${db.table('permissions')} ORDER BY resource ASC, code ASC`),
            db.query(`SELECT s.id, s.ip_address, s.user_agent, s.last_seen_at, a.email, a.full_name FROM ${db.table('sessions')} s JOIN ${db.table('administrators')} a ON a.id = s.admin_id WHERE s.revoked_at IS NULL ORDER BY s.last_seen_at DESC LIMIT 20`),
            db.query(`SELECT id, full_name, email, role, status, COALESCE(mfa_enabled, 0) AS mfa_enabled, last_login_at FROM ${db.table('administrators')} ORDER BY id ASC`),
            getRolePermissionsMap(ctx),
        ]);
        return reply.view('enterprise/security.njk', {
            title: `Security & RBAC · ${PRODUCT_NAME}`,
            activeNav: 'security',
            session: req.cmsSession,
            ...enterprise,
            roles: rolesRes.rows,
            permissions: permsRes.rows,
            rolePermissionsMap,
            activeSessions: sessionsRes.rows,
            users: usersRes.rows,
            notice: query.status ? `RBAC & Security updated (${query.status.replace(/_/g, ' ')}).` : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/security/roles/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const rawPerms = body.permissions;
        const permList = Array.isArray(rawPerms)
            ? rawPerms.map((p) => String(p))
            : String(rawPerms || '').split(',').map((s) => s.trim()).filter(Boolean);
        const res = await createCustomRole(ctx, {
            slug: typeof body.slug === 'string' ? body.slug : undefined,
            name: String(body.name || ''),
            scope: body.scope === 'global' ? 'global' : 'tenant',
            description: String(body.description || ''),
            permissions: permList,
            actorRole: session.role,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
        });
        if (!res.ok) {
            return reply.redirect('/super-admin/security?error=' + encodeURIComponent(res.error));
        }
        return reply.redirect('/super-admin/security?status=role_created');
    });
    app.post('/super-admin/security/roles/:slug/permissions', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { slug } = req.params;
        const body = (req.body || {});
        const rawPerms = body.permissions;
        const permList = Array.isArray(rawPerms)
            ? rawPerms.map((p) => String(p))
            : String(rawPerms || '').split(',').map((s) => s.trim()).filter(Boolean);
        const res = await updateRolePermissions(ctx, slug, permList, session.role, session.email, getClientIp(req));
        if (!res.ok) {
            return reply.redirect('/super-admin/security?error=' + encodeURIComponent(res.error));
        }
        return reply.redirect('/super-admin/security?status=role_permissions_updated');
    });
    app.post('/super-admin/security/roles/:slug/delete', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { slug } = req.params;
        const res = await deleteCustomRole(ctx, slug, session.role, session.email, getClientIp(req));
        if (!res.ok) {
            return reply.redirect('/super-admin/security?error=' + encodeURIComponent(res.error));
        }
        return reply.redirect('/super-admin/security?status=role_deleted');
    });
    app.post('/super-admin/security/users/assign', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const userId = Number(body.user_id || 0);
        const roleSlug = String(body.role_slug || '').trim();
        const tenantId = String(body.tenant_id || '').trim() || undefined;
        if (!userId || !roleSlug) {
            return reply.redirect('/super-admin/security?error=' + encodeURIComponent('Select a valid account and role.'));
        }
        if (roleSlug === 'super_admin') {
            const dbCheck = ctx.dbManager.get();
            const targetRow = await dbCheck.query(`SELECT role FROM ${dbCheck.table('administrators')} WHERE id = ? LIMIT 1`, [userId]);
            if (targetRow.rows[0] && targetRow.rows[0].role !== 'super_admin' && body.confirm_super_admin !== 'yes') {
                return reply.redirect('/super-admin/security?error=' + encodeURIComponent('Explicit confirmation is required before granting Super Administrator privileges.'));
            }
        }
        const res = await assignUserRoleAndTenant(ctx, {
            userId,
            roleSlug,
            tenantId,
            actorRole: session.role,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
        });
        if (!res.ok) {
            return reply.redirect('/super-admin/security?error=' + encodeURIComponent(res.error));
        }
        return reply.redirect('/super-admin/security?status=user_role_assigned');
    });
    app.post('/super-admin/security/users/:userId/status', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const userId = Number(req.params.userId || 0);
        const nextStatus = String((req.body || {}).status || '').trim();
        if (!userId || !['active', 'suspended'].includes(nextStatus)) {
            return reply.redirect('/super-admin/security?error=' + encodeURIComponent('Invalid account status request.'));
        }
        const db = ctx.dbManager.get();
        const targetRes = await db.query(`SELECT id, email, role, status FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [userId]);
        const target = targetRes.rows[0];
        if (!target) {
            return reply.redirect('/super-admin/security?error=' + encodeURIComponent('User account not found.'));
        }
        if (nextStatus === 'suspended' && target.role === 'super_admin' && target.status === 'active') {
            const supRes = await db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('administrators')} WHERE role = 'super_admin' AND status = 'active'`);
            if (Number(supRes.rows[0]?.cnt || 0) <= 1) {
                return reply.redirect('/super-admin/security?error=' + encodeURIComponent('Cannot suspend the last active Super Administrator.'));
            }
        }
        await db.query(`UPDATE ${db.table('administrators')} SET status = ?, updated_at = ? WHERE id = ?`, [nextStatus, new Date().toISOString(), target.id]);
        if (nextStatus === 'suspended') {
            await ctx.sessions.revokeAllSessions(target.id);
        }
        await ctx.audit.log({
            eventType: nextStatus === 'suspended' ? 'user.suspended' : 'user.activated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `${nextStatus === 'suspended' ? 'Suspended' : 'Activated'} account ${target.email}`,
        });
        return reply.redirect('/super-admin/security?status=user_' + nextStatus);
    });
    app.post('/super-admin/security/users/:userId/revoke-sessions', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const userId = Number(req.params.userId || 0);
        if (!userId) {
            return reply.redirect('/super-admin/security?error=' + encodeURIComponent('Invalid account identifier.'));
        }
        const count = await ctx.sessions.revokeAllSessions(userId);
        await ctx.audit.log({
            eventType: 'auth.sessions_revoked_by_admin',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Revoked ${count} active session(s) for account #${userId}`,
        });
        return reply.redirect('/super-admin/security?status=user_sessions_revoked');
    });
    // ===== SECRETS VAULT (AES-256-GCM encrypted at rest) =====
    app.get('/super-admin/settings/secrets', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const [enterprise, secrets] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            ctx.vault.listSummaries(),
        ]);
        const query = req.query;
        return reply.view('enterprise/secrets.njk', {
            title: `Secrets Vault · ${PRODUCT_NAME}`,
            activeNav: 'secrets',
            session: req.cmsSession,
            ...enterprise,
            secrets,
            notice: query.status ? `Secret ${query.status.replace(/_/g, ' ')}.` : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/settings/secrets/store', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const name = String(body.name || '').trim();
        const value = String(body.value || '');
        if (!name || !value)
            return reply.redirect('/super-admin/settings/secrets?error=' + encodeURIComponent('Secret name and value are required.'));
        await ctx.vault.store({
            name,
            value,
            scope: body.scope || 'platform',
            providerTag: body.provider_tag || null,
            actorEmail: session.email,
        });
        await ctx.audit.log({
            eventType: 'secret.stored',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Stored encrypted secret "${name}" (AES-256-GCM, value redacted)`,
        });
        return reply.redirect('/super-admin/settings/secrets?status=stored_encrypted');
    });
    app.post('/super-admin/settings/secrets/:secretId/revoke', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { secretId } = req.params;
        await ctx.vault.revoke(secretId);
        await ctx.audit.log({
            eventType: 'secret.revoked',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Revoked secret ${secretId}`,
        });
        return reply.redirect('/super-admin/settings/secrets?status=revoked');
    });
    // ===== BACKGROUND JOBS, QUEUES & TENANT-SCOPED CACHE =====
    app.get('/super-admin/operations/jobs', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const [jobsRes, cacheRes] = await Promise.all([
            db.query(`SELECT * FROM ${db.table('background_jobs')} ORDER BY id DESC LIMIT 40`),
            db.query(`SELECT cache_key, tenant_id, namespace, expires_at, updated_at FROM ${db.table('cache_entries')} WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT 30`, [enterprise.activeTenant.tenant_id]),
        ]);
        const query = req.query;
        return reply.view('enterprise/jobs.njk', {
            title: `Background Jobs & Cache · ${PRODUCT_NAME}`,
            activeNav: 'jobs',
            session: req.cmsSession,
            ...enterprise,
            jobs: jobsRes.rows,
            cacheEntries: cacheRes.rows,
            notice: query.status ? `Operation completed: ${query.status.replace(/_/g, ' ')}.` : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/operations/jobs/enqueue', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        await ctx.jobsCache.enqueue({
            queueName: String(body.queue_name || 'default'),
            jobType: String(body.job_type || 'cache_warmup'),
            tenantId: enterprise.activeTenant.tenant_id,
            priority: Number(body.priority || 5),
            payload: { triggeredBy: session.email },
        });
        return reply.redirect('/super-admin/operations/jobs?status=job_enqueued');
    });
    app.post('/super-admin/operations/jobs/run-batch', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        requireValidCsrf(req, req.cmsSession.csrfToken);
        const result = await ctx.jobsCache.processNextBatch(10);
        return reply.redirect(`/operations/jobs?status=processed_${result.processed}_failed_${result.failed}`);
    });
    app.post('/super-admin/operations/jobs/:jobId/retry', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        requireValidCsrf(req, req.cmsSession.csrfToken);
        const { jobId } = req.params;
        await ctx.jobsCache.retryJob(jobId);
        return reply.redirect('/super-admin/operations/jobs?status=job_requeued');
    });
    app.post('/super-admin/operations/cache/purge', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        requireValidCsrf(req, req.cmsSession.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const cleared = await ctx.jobsCache.invalidateTenantCache(enterprise.activeTenant.tenant_id);
        return reply.redirect(`/operations/jobs?status=cleared_${cleared}_cache_entries`);
    });
    // ===== DEVELOPER: UNIVERSAL REST API & WEBHOOKS =====
    app.get('/super-admin/developer/api', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const [keysRes, opsRes, hooksRes, delivRes] = await Promise.all([
            db.query(`SELECT key_id, tenant_id, name, key_prefix, scopes_json, status, last_used_at, created_at FROM ${db.table('api_keys')} WHERE tenant_id = ? ORDER BY id DESC`, [tenantId]),
            db.query(`SELECT * FROM ${db.table('api_operations')} ORDER BY path ASC`),
            db.query(`SELECT * FROM ${db.table('webhooks')} WHERE tenant_id = ? ORDER BY id DESC`, [tenantId]),
            db.query(`SELECT * FROM ${db.table('webhook_deliveries')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 20`, [tenantId]),
        ]);
        const query = req.query;
        return reply.view('enterprise/api-webhooks.njk', {
            title: `REST API & Webhooks · ${PRODUCT_NAME}`,
            activeNav: 'api',
            session: req.cmsSession,
            ...enterprise,
            apiKeys: keysRes.rows,
            operations: opsRes.rows,
            webhooks: hooksRes.rows,
            deliveries: delivRes.rows,
            newlyCreatedKey: query.new_key || null,
            notice: query.status ? `Updated: ${query.status.replace(/_/g, ' ')}.` : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/developer/api-keys/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const name = String(body.name || '').trim();
        if (!name)
            return reply.redirect('/super-admin/developer/api?error=' + encodeURIComponent('API key name is required.'));
        const rawScopes = Array.isArray(body.scopes)
            ? body.scopes.map((s) => String(s))
            : String(body.scopes || '').split(',').map((s) => s.trim()).filter(Boolean);
        const scopes = rawScopes.length > 0 ? Array.from(new Set(rawScopes)) : ['tenant:app:read', 'analytics:write'];
        const rawKey = `bh_live_${crypto.randomBytes(20).toString('base64url')}`;
        const keyHash = crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
        const db = ctx.dbManager.get();
        await db.query(`INSERT INTO ${db.table('api_keys')} (key_id, tenant_id, name, key_prefix, key_hash, scopes_json, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`, [`key_${crypto.randomBytes(6).toString('hex')}`, enterprise.activeTenant.tenant_id, name, rawKey.slice(0, 14), keyHash, JSON.stringify(scopes), session.email, new Date().toISOString()]);
        await ctx.audit.log({
            eventType: 'api_key.created',
            tenantId: enterprise.activeTenant.tenant_id,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Created scoped API key "${name}" (${rawKey.slice(0, 14)}...) with scopes [${scopes.join(', ')}]`,
        });
        return reply.redirect('/super-admin/developer/api?status=key_created&new_key=' + encodeURIComponent(rawKey));
    });
    app.post('/super-admin/developer/api-keys/:keyId/revoke', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const { keyId } = req.params;
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('api_keys')} SET status = 'revoked', revoked_at = ? WHERE key_id = ? AND tenant_id = ?`, [new Date().toISOString(), keyId, enterprise.activeTenant.tenant_id]);
        await ctx.audit.log({
            eventType: 'api_key.revoked',
            tenantId: enterprise.activeTenant.tenant_id,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Revoked API key ${keyId}`,
        });
        return reply.redirect('/super-admin/developer/api?status=key_revoked');
    });
    app.post('/super-admin/developer/webhooks/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const targetUrl = String(body.target_url || '').trim();
        const safety = isSafeWebhookTargetUrl(targetUrl);
        if (!safety.ok) {
            return reply.redirect('/super-admin/developer/api?error=' + encodeURIComponent(safety.reason || 'Unsafe webhook URL.'));
        }
        const secretValue = crypto.randomBytes(24).toString('hex');
        const secretId = await ctx.vault.store({
            name: `webhook_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            value: secretValue,
            scope: 'webhook',
            providerTag: 'hmac-sha256',
            actorEmail: session.email,
        });
        const db = ctx.dbManager.get();
        await db.query(`INSERT INTO ${db.table('webhooks')} (webhook_id, tenant_id, app_id, target_url, events_json, secret_id, status, created_by, created_at)
       VALUES (?, ?, 'app_central_cms', ?, ?, ?, 'active', ?, ?)`, [`wh_${crypto.randomBytes(6).toString('hex')}`, enterprise.activeTenant.tenant_id, targetUrl, JSON.stringify(String(body.events || 'tenant.updated,plugin.installed').split(',').map((s) => s.trim())), secretId, session.email, new Date().toISOString()]);
        return reply.redirect('/super-admin/developer/api?status=webhook_created');
    });
    app.post('/super-admin/developer/webhooks/:webhookId/test', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        requireValidCsrf(req, req.cmsSession.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const { webhookId } = req.params;
        await ctx.webhooks.recordAndDispatch({
            webhookId,
            tenantId: enterprise.activeTenant.tenant_id,
            eventName: 'cms.ping',
            payload: { source: 'BasketHunt Enterprise CMS' },
            simulateOnly: true,
        });
        return reply.redirect('/super-admin/developer/api?status=signed_test_recorded');
    });
    // ===== AUDIT & ACTIVITY =====
    const csvSafeCell = (val) => {
        let s = String(val ?? '').replace(/\r?\n/g, ' ');
        if (/^[=+\-@\t\r]/.test(s))
            s = `'${s}`;
        return `"${s.replace(/"/g, '""')}"`;
    };
    const buildAuditFilterSql = (qObj) => {
        const clauses = [];
        const params = [];
        const q = String(qObj.q || '').trim();
        const eventType = String(qObj.event_type || '').trim();
        const actor = String(qObj.actor || '').trim();
        const fromDate = String(qObj.from || '').trim();
        const toDate = String(qObj.to || '').trim();
        if (q) {
            clauses.push('(summary LIKE ? OR event_type LIKE ? OR actor_email LIKE ?)');
            const like = `%${q}%`;
            params.push(like, like, like);
        }
        if (eventType) {
            clauses.push('event_type = ?');
            params.push(eventType);
        }
        if (actor) {
            clauses.push('actor_email LIKE ?');
            params.push(`%${actor}%`);
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) {
            clauses.push('created_at >= ?');
            params.push(`${fromDate}T00:00:00.000Z`);
        }
        if (/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
            clauses.push('created_at <= ?');
            params.push(`${toDate}T23:59:59.999Z`);
        }
        const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        return { whereSql, params, filters: { q, event_type: eventType, actor, from: fromDate, to: toDate } };
    };
    app.get('/super-admin/audit', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const query = (req.query || {});
        const allowedSizes = [10, 25, 50, 100];
        const reqSize = Number(query.per_page || 25);
        const perPage = allowedSizes.includes(reqSize) ? reqSize : 25;
        const page = Math.max(1, Math.floor(Number(query.page || 1)) || 1);
        const { whereSql, params, filters } = buildAuditFilterSql(query);
        const db = ctx.dbManager.get();
        const [enterprise, countRes, rowsRes, typesRes] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('audit_logs')} ${whereSql}`, params),
            db.query(`SELECT * FROM ${db.table('audit_logs')} ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, perPage, (page - 1) * perPage]),
            db.query(`SELECT DISTINCT event_type FROM ${db.table('audit_logs')} ORDER BY event_type ASC LIMIT 100`),
        ]);
        const totalItems = Number(countRes.rows[0]?.cnt || 0);
        const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
        return reply.view('enterprise/audit.njk', {
            title: `Audit & Activity · ${PRODUCT_NAME}`,
            activeNav: 'audit',
            session: req.cmsSession,
            ...enterprise,
            auditLogs: rowsRes.rows,
            eventTypes: typesRes.rows.map((r) => r.event_type),
            filters,
            pagination: {
                page: Math.min(page, totalPages),
                perPage,
                totalItems,
                totalPages,
                hasPrev: page > 1,
                hasNext: page < totalPages,
            },
        });
    });
    app.get('/super-admin/audit/export', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const query = (req.query || {});
        const { whereSql, params } = buildAuditFilterSql(query);
        const db = ctx.dbManager.get();
        const res = await db.query(`SELECT created_at, event_type, summary, actor_email, ip_address, tenant_id
         FROM ${db.table('audit_logs')} ${whereSql}
        ORDER BY id DESC LIMIT 5000`, params);
        const lines = [
            'timestamp,event_type,summary,actor_email,ip_address,tenant_id',
            ...res.rows.map((r) => [
                csvSafeCell(r.created_at),
                csvSafeCell(r.event_type),
                csvSafeCell(r.summary),
                csvSafeCell(r.actor_email),
                csvSafeCell(r.ip_address || ''),
                csvSafeCell(r.tenant_id || ''),
            ].join(',')),
        ];
        reply.header('Content-Type', 'text/csv; charset=utf-8');
        reply.header('Content-Disposition', 'attachment; filename="baskethunt-audit-logs.csv"');
        reply.header('X-Content-Type-Options', 'nosniff');
        return reply.send(lines.join('\n') + '\n');
    });
    // ===== MIGRATION CENTER (Separate from Update Center, PDF Sec 25) =====
    app.get('/super-admin/migrations', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const [enterprise, archives] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            ctx.migrationCenter.listArchives(25),
        ]);
        const query = req.query;
        return reply.view('enterprise/migrations.njk', {
            title: `Migration Center · ${PRODUCT_NAME}`,
            activeNav: 'migrations',
            session: req.cmsSession,
            ...enterprise,
            archives: archives.map((a) => ({ ...a, sizeFormatted: formatBytes(Number(a.size_bytes || 0)) })),
            notice: query.status === 'created' ? 'Verified migration archive generated with manifest and SHA-256 checksum.' : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/migrations/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const mode = body.mode === 'selective' ? 'selective' : 'full';
        const consistencyMode = body.consistency_mode === 'low_downtime' ? 'low_downtime' : 'offline';
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const arch = await ctx.migrationCenter.createArchive({
            mode,
            consistencyMode,
            selectedTenants: mode === 'selective' ? [enterprise.activeTenant.tenant_id] : [],
            includeMedia: body.include_media !== 'false',
            includeSecrets: body.include_secrets !== 'false',
            actorEmail: session.email,
        });
        await ctx.audit.log({
            eventType: 'migration.archive_created',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Created ${mode} migration archive ${arch.archive_id}`,
        });
        return reply.redirect('/super-admin/migrations?status=created');
    });
    app.get('/super-admin/migrations/download/:filename', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const { filename } = req.params;
        const full = ctx.migrationCenter.resolveArchivePath(filename);
        if (!full)
            return reply.code(404).send({ error: 'Migration archive not found.' });
        reply.header('Content-Disposition', `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
        return reply.type('application/zip').send(fs.createReadStream(full));
    });
}
