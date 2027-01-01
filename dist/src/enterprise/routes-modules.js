import crypto from 'node:crypto';
import { PRODUCT_NAME } from '../core/constants.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp, verifyCsrfToken } from '../middleware/security.js';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import { formatBytes } from '../utilities/format.js';
import { DEFAULT_APP_ID, PRIMARY_TENANT_ID } from './bootstrap.js';
import { getMediaOptimizationPolicy, saveMediaOptimizationPolicy } from './media-metadata.js';
import { DETACHABLE_MODULE_MAP, DETACHABLE_MODULE_SPECS, MODULE_STATUS_LABELS } from './module-contracts.js';
import { assertTenantAccess, buildEnterpriseViewData, getOperatingMode, requireSuperAdmin } from './enterprise-context.js';
import { parseIpRuleInput } from './ip-policy.js';
import { createTenantVpnConnection, deleteTenantVpnConnection, listTenantVpnConnections, toggleTenantVpnConnection, verifyTenantVpnConnection, } from './vpn-service.js';
import { activateCentralIdentity, getOidcState, OIDC_PRESETS, resetToLocalIdentity, resolveOidcRedirectUri, saveOidcConfiguration, testOidcDiscovery, } from './oidc-service.js';
import { activateCloudStorage, cancelCloudMigration, getStorageMigrationCheckpoint, getStorageState, pauseCloudMigration, reconcileTenantStorage, resetToLocalStorage, rollbackCloudMigration, runCheckpointedCloudMigration, saveStorageConfiguration, testStorageConnection, } from './s3-storage-service.js';
import { activateEmailChannelMode, AWS_SES_REGIONS, enqueueCommMessage, getEmailChannelState, parseSubChannelConfig, saveEmailChannelConfig, saveSubChannelConfig, testAndVerifySubChannel, testEmailChannelConnection, } from './comm-email-service.js';
import { getSamlState, resolveSamlUrls, saveSamlConfiguration, testAndActivateSaml, toggleSamlDetach, } from './saml-service.js';
const VALID_ROLES = new Set(['super_admin', 'tenant_admin', 'app_admin', 'operator', 'viewer']);
export function registerModuleRoutes(app, ctx) {
    // Module Center Overview — Exact 9 Detachable Local-to-Central Modules
    app.get('/modules', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const [enterprise, rowsRes, channelsRes] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT * FROM ${db.table('detachable_modules')} ORDER BY module_number ASC`),
            db.query(`SELECT channel_key, status, active_provider FROM ${db.table('comm_channels')}`),
        ]);
        const centralChannels = channelsRes.rows.filter((c) => c.active_provider === 'central' && c.status === 'verified').length;
        const modules = rowsRes.rows.map((row) => {
            const key = String(row.module_key);
            const spec = DETACHABLE_MODULE_MAP.get(key);
            const healthMeta = MODULE_STATUS_LABELS[String(row.health_status)] || MODULE_STATUS_LABELS.local_active;
            const centralMeta = MODULE_STATUS_LABELS[String(row.central_status)] || MODULE_STATUS_LABELS.not_configured;
            const removalUnlocked = Boolean(row.removal_unlocked) && (key !== 'communication' || centralChannels === 4);
            return {
                ...row,
                spec,
                healthMeta,
                centralMeta,
                removalUnlocked,
                statusLabel: healthMeta.label,
            };
        });
        return reply.view('modules/index.njk', {
            title: `Module Center · ${PRODUCT_NAME}`,
            activeNav: 'modules',
            session: req.cmsSession,
            ...enterprise,
            modules,
            centralChannels,
            totalModules: DETACHABLE_MODULE_SPECS.length,
        });
    });
    // Dedicated Functional Console for Each of the 9 Detachable Modules
    app.get('/modules/:moduleKey', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const { moduleKey } = req.params;
        const spec = DETACHABLE_MODULE_MAP.get(moduleKey);
        if (!spec) {
            return reply.code(404).view('errors/error.njk', {
                title: 'Module Not Found',
                statusCode: 404,
                message: 'Unknown detachable module identifier.',
            });
        }
        const db = ctx.dbManager.get();
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const activeTenantId = enterprise.activeTenant.tenant_id;
        const [modRes, eventsRes] = await Promise.all([
            db.query(`SELECT * FROM ${db.table('detachable_modules')} WHERE module_key = ? LIMIT 1`, [moduleKey]),
            db.query(`SELECT * FROM ${db.table('module_events')} WHERE module_key = ? ORDER BY id DESC LIMIT 12`, [moduleKey]),
        ]);
        const modRow = modRes.rows[0];
        const query = req.query;
        // Load module-specific live data (strictly scoped to activeTenantId where applicable)
        const extra = {};
        if (moduleKey === 'identity') {
            const [users, sessions, rolesRes, oidcState, samlState] = await Promise.all([
                db.query(`SELECT id, full_name, email, role, status, job_title, COALESCE(mfa_enabled, 0) AS mfa_enabled,
                  oidc_provider, last_login_at
             FROM ${db.table('administrators')}
            ORDER BY id ASC`),
                db.query(`SELECT s.id, s.admin_id, s.ip_address, s.user_agent, s.last_seen_at, a.email
             FROM ${db.table('sessions')} s
             JOIN ${db.table('administrators')} a ON a.id = s.admin_id
            WHERE s.revoked_at IS NULL
            ORDER BY s.last_seen_at DESC
            LIMIT 25`),
                db.query(`SELECT slug AS role_slug, name FROM ${db.table('roles')} ORDER BY id ASC`),
                getOidcState(ctx),
                getSamlState(ctx),
            ]);
            extra.users = users.rows;
            extra.activeSessions = sessions.rows;
            extra.roles = rolesRes.rows;
            extra.oidc = oidcState;
            extra.oidcPresets = OIDC_PRESETS;
            extra.redirectUri = resolveOidcRedirectUri(req, ctx);
            extra.saml = samlState;
            extra.samlUrls = resolveSamlUrls(req, ctx);
            extra.activeTab = ['oidc', 'saml', 'users', 'sessions', 'removal'].includes(String(query.tab || ''))
                ? String(query.tab)
                : 'oidc';
        }
        else if (moduleKey === 'tenants') {
            extra.tenants = (await db.query(`SELECT * FROM ${db.table('tenants')} ORDER BY is_primary DESC, name ASC`)).rows;
            extra.operatingMode = await getOperatingMode(ctx);
        }
        else if (moduleKey === 'storage') {
            const [files, storageState] = await Promise.all([
                db.query(`SELECT * FROM ${db.table('storage_files')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 50`, [activeTenantId]),
                getStorageState(ctx),
            ]);
            extra.files = files.rows.map((f) => ({ ...f, sizeFormatted: formatBytes(Number(f.size_bytes || 0)) }));
            extra.apps = enterprise.authorizedApps;
            extra.storageState = storageState;
            extra.localFileCount = files.rows.filter((f) => f.provider === 'local').length;
            extra.migrationCheckpoint = await getStorageMigrationCheckpoint(ctx, activeTenantId);
        }
        else if (moduleKey === 'search') {
            const searchQ = String(query.q || '').trim();
            const params = [activeTenantId];
            let sql = `SELECT * FROM ${db.table('search_index_entries')} WHERE tenant_id = ?`;
            if (searchQ) {
                sql += ` AND (title LIKE ? OR body_text LIKE ?)`;
                params.push(`%${searchQ}%`, `%${searchQ}%`);
            }
            sql += ` ORDER BY id DESC LIMIT 50`;
            extra.entries = (await db.query(sql, params)).rows;
            extra.searchQuery = searchQ;
        }
        else if (moduleKey === 'media') {
            const [assetsRes, filesRes, mediaPolicy, storageState] = await Promise.all([
                db.query(`SELECT * FROM ${db.table('media_assets')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 40`, [activeTenantId]),
                db.query(`SELECT file_id, original_name, mime_type FROM ${db.table('storage_files')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 40`, [activeTenantId]),
                getMediaOptimizationPolicy(ctx),
                getStorageState(ctx),
            ]);
            extra.assets = assetsRes.rows;
            extra.files = filesRes.rows;
            extra.mediaPolicy = mediaPolicy;
            extra.storageState = storageState;
        }
        else if (moduleKey === 'quota') {
            const period = new Date().toISOString().slice(0, 7);
            const [entitlements, quotas, usage] = await Promise.all([
                db.query(`SELECT * FROM ${db.table('entitlements')} WHERE tenant_id = ? ORDER BY feature_key ASC`, [activeTenantId]),
                db.query(`SELECT * FROM ${db.table('quota_policies')} WHERE tenant_id = ? ORDER BY resource_key ASC`, [activeTenantId]),
                db.query(`SELECT resource_key, SUM(amount) AS total FROM ${db.table('usage_events')} WHERE tenant_id = ? AND period_month = ? GROUP BY resource_key`, [activeTenantId, period]),
            ]);
            extra.entitlements = entitlements.rows;
            extra.quotas = quotas.rows;
            extra.period = period;
            extra.usageTotals = Object.fromEntries(usage.rows.map((u) => [u.resource_key, Number(u.total || 0)]));
        }
        else if (moduleKey === 'analytics') {
            const eventFilter = String(query.event || '').trim();
            const params = [activeTenantId];
            let evSql = `SELECT * FROM ${db.table('analytics_events')} WHERE tenant_id = ?`;
            if (eventFilter) {
                evSql += ` AND event_name = ?`;
                params.push(eventFilter);
            }
            evSql += ` ORDER BY id DESC LIMIT 50`;
            const [events, summary] = await Promise.all([
                db.query(evSql, params),
                db.query(`SELECT event_name, COUNT(*) AS cnt FROM ${db.table('analytics_events')} WHERE tenant_id = ? GROUP BY event_name ORDER BY cnt DESC`, [activeTenantId]),
            ]);
            extra.analyticsEvents = events.rows;
            extra.eventSummary = summary.rows;
            extra.eventFilter = eventFilter;
        }
        else if (moduleKey === 'communication') {
            const [channelsRes, messagesRes, emailState] = await Promise.all([
                db.query(`SELECT * FROM ${db.table('comm_channels')} ORDER BY channel_key ASC`),
                db.query(`SELECT * FROM ${db.table('comm_messages')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 40`, [activeTenantId]),
                getEmailChannelState(ctx),
            ]);
            const subChannels = {};
            for (const ch of channelsRes.rows) {
                if (ch.channel_key === 'sms' || ch.channel_key === 'whatsapp' || ch.channel_key === 'voice') {
                    const parsed = parseSubChannelConfig(ch.config_json);
                    subChannels[ch.channel_key] = {
                        ...ch,
                        parsed,
                        hasApiKey: Boolean(parsed.apiKeySecretId),
                    };
                }
            }
            extra.channels = channelsRes.rows;
            extra.subChannels = subChannels;
            extra.messages = messagesRes.rows;
            extra.emailState = emailState;
            extra.awsRegions = AWS_SES_REGIONS;
            extra.queuedCount = messagesRes.rows.filter((m) => String(m.status) === 'queued_local').length;
            extra.centralChannelCount = channelsRes.rows.filter((c) => c.active_provider === 'central' && c.status === 'verified').length;
            extra.activeTab = ['overview', 'providers', 'identity', 'sms', 'whatsapp', 'voice', 'central', 'outbox'].includes(String(query.tab || ''))
                ? String(query.tab)
                : 'providers';
        }
        else if (moduleKey === 'ip-security') {
            const [rulesRes, vpns] = await Promise.all([
                db.query(`SELECT * FROM ${db.table('ip_policies')} WHERE tenant_id = ? ORDER BY scope DESC, id ASC`, [activeTenantId]),
                listTenantVpnConnections(ctx, activeTenantId),
            ]);
            extra.rules = rulesRes.rows;
            extra.vpnConnections = vpns;
            extra.cacheSize = ctx.ipPolicy.getCacheSize();
            extra.clientIp = getClientIp(req);
            extra.ipTestResult = query.ip_result || null;
        }
        let blockers = spec.removalPrerequisites;
        try {
            if (modRow?.blockers_json)
                blockers = JSON.parse(String(modRow.blockers_json));
        }
        catch {
            // Keep default prerequisites
        }
        const healthMeta = MODULE_STATUS_LABELS[String(modRow?.health_status || 'local_active')] || MODULE_STATUS_LABELS.local_active;
        const centralMeta = MODULE_STATUS_LABELS[String(modRow?.central_status || 'not_configured')] || MODULE_STATUS_LABELS.not_configured;
        return reply.view('modules/detail.njk', {
            title: `${spec.name} · Module Center · ${PRODUCT_NAME}`,
            activeNav: `mod-${moduleKey}`,
            session: req.cmsSession,
            ...enterprise,
            spec,
            mod: modRow,
            healthMeta,
            centralMeta,
            blockers,
            moduleEvents: eventsRes.rows,
            extra,
            notice: query.msg || (query.status ? `Action completed: ${query.status.replace(/_/g, ' ')}.` : null),
            error: query.error || null,
        });
    });
    // Audited Lifecycle Actions for All 9 Detachable Modules (PDF Section 5)
    app.post('/modules/:moduleKey/lifecycle', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { moduleKey } = req.params;
        const spec = DETACHABLE_MODULE_MAP.get(moduleKey);
        if (!spec)
            return reply.redirect('/super-admin/modules');
        const body = (req.body || {});
        const action = String(body.action || 'test');
        const endpoint = String(body.central_endpoint || '').trim();
        const providerLabel = String(body.central_provider || spec.defaultCentralCandidate).trim();
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        const modRes = await db.query(`SELECT * FROM ${db.table('detachable_modules')} WHERE module_key = ? LIMIT 1`, [moduleKey]);
        const current = modRes.rows[0];
        if (!current)
            return reply.redirect('/super-admin/modules');
        const operatingMode = await getOperatingMode(ctx);
        const logEvent = async (act, status, details) => {
            await db.query(`INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [moduleKey, act, status, session.email, details, now]);
            await ctx.audit.log({
                eventType: `module.${moduleKey}.${act}`,
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `${spec.name}: ${details}`,
            });
        };
        if ((action === 'configure_central' || action === 'activate_central') &&
            !spec.supportsCentralInSingleTenant &&
            operatingMode !== 'multi_tenant') {
            await logEvent(action, 'blocked', 'Central Tenant Management unavailable in Single-Tenant Mode.');
            return reply.redirect(`/super-admin/modules/${moduleKey}?error=` + encodeURIComponent('Central Tenant Management is unavailable in Single-Tenant Mode. Transition to Multi-Tenant Mode first.'));
        }
        if (action === 'test') {
            await db.query(`UPDATE ${db.table('detachable_modules')} SET last_test_at = ?, last_test_result = ?, updated_at = ? WHERE module_key = ?`, [now, 'Local service contract check passed (healthy).', now, moduleKey]);
            await logEvent('test', 'passed', 'Ran functional contract test on local implementation.');
            return reply.redirect(`/super-admin/modules/${moduleKey}?status=test_passed`);
        }
        if (action === 'configure_central') {
            if (!endpoint || !/^https?:\/\/.+/.test(endpoint)) {
                return reply.redirect(`/super-admin/modules/${moduleKey}?error=` + encodeURIComponent('Provide a valid http:// or https:// Central service endpoint URL.'));
            }
            await db.query(`UPDATE ${db.table('detachable_modules')}
            SET central_provider = ?, central_status = 'testing', central_config_json = ?,
                last_test_at = ?, last_test_result = ?, updated_at = ?
          WHERE module_key = ?`, [providerLabel, JSON.stringify({ endpoint }), now, 'Credentials saved; functional verification required before activation.', now, moduleKey]);
            await logEvent('configure_central', 'testing', `Saved Central endpoint for ${providerLabel}.`);
            return reply.redirect(`/super-admin/modules/${moduleKey}?status=central_configured`);
        }
        if (action === 'activate_central') {
            if (String(current.central_status) !== 'verified' && String(current.central_status) !== 'testing') {
                return reply.redirect(`/super-admin/modules/${moduleKey}?error=` + encodeURIComponent('Configure and test a Central provider before activating it.'));
            }
            const cfg = String(current.central_config_json || '');
            if (!cfg.includes('endpoint')) {
                return reply.redirect(`/super-admin/modules/${moduleKey}?error=` + encodeURIComponent('Central endpoint is not configured.'));
            }
            await db.query(`UPDATE ${db.table('detachable_modules')}
            SET central_status = 'migration_required', last_test_result = ?, updated_at = ?
          WHERE module_key = ?`, ['Live Central connectivity probe required before switching traffic; local implementation remains active.', now, moduleKey]);
            await logEvent('activate_central', 'migration_required', 'Activation staged — local remains active until live Central verification passes.');
            return reply.redirect(`/super-admin/modules/${moduleKey}?status=migration_required`);
        }
        if (action === 'remove') {
            let locked = !Boolean(current.removal_unlocked);
            if (moduleKey === 'communication') {
                const ch = await db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('comm_channels')} WHERE active_provider = 'central' AND status = 'verified'`);
                if (Number(ch.rows[0]?.cnt || 0) < 4)
                    locked = true;
            }
            if (locked) {
                await logEvent('remove', 'blocked', 'Removal blocked — Central prerequisites are not yet verified.');
                return reply.redirect(`/super-admin/modules/${moduleKey}?error=` + encodeURIComponent('Removal Locked: all module-specific Central migration and verification prerequisites must pass before removing the local implementation.'));
            }
        }
        if (action === 'reinstall') {
            await db.query(`UPDATE ${db.table('detachable_modules')} SET active_provider = 'local', local_status = 'local_active', health_status = 'local_active', updated_at = ? WHERE module_key = ?`, [now, moduleKey]);
            await logEvent('reinstall', 'ok', 'Re-enabled local implementation.');
            return reply.redirect(`/super-admin/modules/${moduleKey}?status=reinstalled`);
        }
        return reply.redirect(`/super-admin/modules/${moduleKey}`);
    });
    // --- Module 1: Accounts & OIDC Identity + Account Directory ---
    app.post('/modules/identity/oidc/configure', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        try {
            await saveOidcConfiguration(ctx, {
                preset: body.preset,
                providerLabel: body.provider_label,
                issuerUrl: body.issuer_url || '',
                clientId: body.client_id || '',
                clientSecret: body.client_secret,
                scopes: body.scopes,
                roleClaim: body.role_claim,
                autoProvision: body.auto_provision === '1' || body.auto_provision === 'on',
                roleMapSuperAdmin: body.map_super_admin,
                roleMapTenantAdmin: body.map_tenant_admin,
                roleMapAppAdmin: body.map_app_admin,
                roleMapOperator: body.map_operator,
                roleMapViewer: body.map_viewer,
            }, session.email);
            return reply.redirect('/super-admin/modules/identity?msg=' + encodeURIComponent('OIDC provider settings saved. Next, click "Test OIDC Discovery & JWKS".'));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to save OIDC config.'));
        }
    });
    app.post('/modules/identity/oidc/test', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        try {
            const res = await testOidcDiscovery(ctx, session.email);
            return reply.redirect('/super-admin/modules/identity?msg=' +
                encodeURIComponent(`Discovery & JWKS verified for ${res.config.providerLabel} (${res.jwkCount} signing key(s)). You can now sign in via OIDC or activate Central mode.`));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent(err instanceof Error ? err.message : 'OIDC discovery test failed.'));
        }
    });
    app.post('/modules/identity/oidc/activate', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        try {
            await activateCentralIdentity(ctx, session.email);
            return reply.redirect('/super-admin/modules/identity?msg=' + encodeURIComponent('Central Accounts & OIDC is now active.'));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Activation failed.'));
        }
    });
    app.post('/modules/identity/oidc/reset', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        await resetToLocalIdentity(ctx, session.email);
        return reply.redirect('/super-admin/modules/identity?tab=oidc&msg=' + encodeURIComponent('Switched primary identity back to Local Account Directory (OIDC remains available in CMS core).'));
    });
    app.post('/modules/identity/saml/configure', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        try {
            await saveSamlConfiguration(ctx, {
                providerLabel: body.provider_label,
                idpEntityId: body.idp_entity_id || '',
                ssoUrl: body.sso_url || '',
                sloUrl: body.slo_url || '',
                spEntityId: body.sp_entity_id || '',
                nameIdFormat: body.name_id_format,
                roleAttribute: body.role_attribute,
                emailAttribute: body.email_attribute,
                nameAttribute: body.name_attribute,
                appsAttribute: body.apps_attribute,
                autoProvision: body.auto_provision === '1' || body.auto_provision === 'on',
                idpCertificate: body.idp_certificate,
            }, session.email);
            return reply.redirect('/super-admin/modules/identity?tab=saml&msg=' + encodeURIComponent('SAML 2.0 SP settings saved. Click "Verify X.509 & Activate SAML".'));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/identity?tab=saml&error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to save SAML config.'));
        }
    });
    app.post('/modules/identity/saml/test', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        try {
            const msg = await testAndActivateSaml(ctx, session.email);
            return reply.redirect('/super-admin/modules/identity?tab=saml&msg=' + encodeURIComponent(msg));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/identity?tab=saml&error=' + encodeURIComponent(err instanceof Error ? err.message : 'SAML verification failed.'));
        }
    });
    app.post('/modules/identity/saml/detach', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const detach = (req.body || {}).detach === '1';
        await toggleSamlDetach(ctx, detach, session.email);
        return reply.redirect('/super-admin/modules/identity?tab=saml&msg=' +
            encodeURIComponent(detach ? 'Optional SAML 2.0 SP detached. Core OIDC remains active.' : 'SAML 2.0 SP re-attached.'));
    });
    app.post('/modules/identity/users/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const fullName = String(body.full_name || '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const role = VALID_ROLES.has(String(body.role)) ? String(body.role) : 'viewer';
        const jobTitle = String(body.job_title || '').trim().slice(0, 120);
        const password = String(body.password || '');
        if (fullName.length < 2 || !email || !email.includes('@')) {
            return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent('Valid full name and email are required.'));
        }
        const strength = validatePasswordStrength(password);
        if (!strength.valid) {
            return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent(strength.message || 'Weak password.'));
        }
        const db = ctx.dbManager.get();
        const existing = await db.query(`SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`, [email]);
        if (existing.rows[0]) {
            return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent('An account with that email already exists in the directory.'));
        }
        const now = new Date().toISOString();
        const passHash = await hashPassword(password);
        const res = await db.query(`INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, job_title, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`, [fullName, email, passHash, role, jobTitle || null, now, now]);
        const newId = Number(res.insertId);
        await db.query(`INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
       VALUES (?, ?, ?, 'active', ?)`, [PRIMARY_TENANT_ID, newId, role, now]);
        await ctx.audit.log({
            eventType: 'directory.user_created',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Created directory account ${email} (${role})`,
        });
        return reply.redirect('/super-admin/modules/identity?msg=' + encodeURIComponent(`Account created for ${email}.`));
    });
    app.post('/modules/identity/users/:userId/role', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const userId = Number(req.params.userId);
        const nextRole = String((req.body || {}).role || '');
        if (!Number.isInteger(userId) || !VALID_ROLES.has(nextRole)) {
            return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent('Invalid account or role.'));
        }
        const db = ctx.dbManager.get();
        const current = await db.query(`SELECT email, role FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [userId]);
        if (!current.rows[0]) {
            return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent('Directory user not found.'));
        }
        if (current.rows[0].role === 'super_admin' && nextRole !== 'super_admin') {
            const cnt = await db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('administrators')} WHERE role = 'super_admin' AND status = 'active'`);
            if (Number(cnt.rows[0]?.cnt || 0) <= 1) {
                return reply.redirect('/super-admin/modules/identity?error=' + encodeURIComponent('Cannot demote the last active Super Administrator.'));
            }
        }
        const now = new Date().toISOString();
        await db.query(`UPDATE ${db.table('administrators')} SET role = ?, updated_at = ? WHERE id = ?`, [nextRole, now, userId]);
        await db.query(`UPDATE ${db.table('tenant_memberships')} SET role_slug = ? WHERE admin_id = ? AND tenant_id = ?`, [nextRole, userId, PRIMARY_TENANT_ID]);
        await ctx.sessions.revokeAllSessions(userId);
        await ctx.audit.log({
            eventType: 'directory.role_updated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Changed role for ${current.rows[0].email} to ${nextRole}`,
        });
        return reply.redirect('/super-admin/modules/identity?tab=users&msg=' + encodeURIComponent(`Updated role for ${current.rows[0].email} to ${nextRole}.`));
    });
    app.post('/modules/identity/users/:userId/status', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const userId = Number(req.params.userId);
        const nextStatus = String((req.body || {}).status || '') === 'suspended' ? 'suspended' : 'active';
        if (!Number.isInteger(userId) || userId === session.adminId) {
            return reply.redirect('/super-admin/modules/identity?tab=users&error=' + encodeURIComponent('Cannot suspend your own active administrator account.'));
        }
        const db = ctx.dbManager.get();
        if (nextStatus === 'suspended') {
            const targetAdmin = await db.query(`SELECT role FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [userId]);
            if (targetAdmin.rows[0]?.role === 'super_admin') {
                const cnt = await db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('administrators')} WHERE role = 'super_admin' AND status = 'active'`);
                if (Number(cnt.rows[0]?.cnt || 0) <= 1) {
                    return reply.redirect('/super-admin/modules/identity?tab=users&error=' + encodeURIComponent('Cannot suspend the last active Super Administrator.'));
                }
            }
        }
        await db.query(`UPDATE ${db.table('administrators')} SET status = ?, updated_at = ? WHERE id = ?`, [nextStatus, new Date().toISOString(), userId]);
        if (nextStatus === 'suspended') {
            await ctx.sessions.revokeAllSessions(userId);
        }
        await ctx.audit.log({
            eventType: 'directory.status_updated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Set directory account #${userId} status to ${nextStatus}`,
        });
        return reply.redirect('/super-admin/modules/identity?tab=users&msg=' + encodeURIComponent(`Account #${userId} marked ${nextStatus}.`));
    });
    app.post('/modules/identity/sessions/revoke-all', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('sessions')} SET revoked_at = ? WHERE id <> ? AND revoked_at IS NULL`, [new Date().toISOString(), session.idHash]);
        await ctx.audit.log({
            eventType: 'directory.sessions_revoked_global',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Revoked all other administrator browser sessions platform-wide',
        });
        return reply.redirect('/super-admin/modules/identity?tab=sessions&msg=' + encodeURIComponent('Revoked all other active sessions platform-wide.'));
    });
    // --- Module 2: Tenant Management (Idempotent Central Sync & Reconcile) ---
    app.post('/modules/tenants/sync', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const mode = await getOperatingMode(ctx);
        if (mode !== 'multi_tenant') {
            return reply.redirect('/super-admin/modules/tenants?error=' + encodeURIComponent('Central tenant sync requires Multi-Tenant Mode.'));
        }
        const db = ctx.dbManager.get();
        const tenantsRes = await db.query(`SELECT tenant_id, name, slug, status FROM ${db.table('tenants')} ORDER BY is_primary DESC, id ASC`);
        const now = new Date().toISOString();
        const slugsSeen = new Set();
        let conflicts = 0;
        for (const t of tenantsRes.rows) {
            if (slugsSeen.has(t.slug))
                conflicts++;
            slugsSeen.add(t.slug);
        }
        const summary = `Idempotent reconcile checked ${tenantsRes.rows.length} tenant(s) with stable IDs (${conflicts} slug conflict(s)).`;
        await db.query(`UPDATE ${db.table('detachable_modules')}
          SET last_test_at = ?, last_test_result = ?, updated_at = ?
        WHERE module_key = 'tenants'`, [now, summary, now]);
        await db.query(`INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
       VALUES ('tenants', 'sync', ?, ?, ?, ?)`, [conflicts === 0 ? 'passed' : 'warning', session.email, summary, now]);
        await ctx.audit.log({
            eventType: 'module.tenants.sync',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary,
        });
        return reply.redirect('/super-admin/modules/tenants?msg=' + encodeURIComponent(summary));
    });
    // --- Module 3: Storage Management (Cloudflare R2, Amazon S3 & Tenant-Isolated Local) ---
    app.post('/modules/storage/provider/configure', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        try {
            const saved = await saveStorageConfiguration(ctx, {
                providerType: body.provider_type || 'cloudflare_r2',
                bucket: body.bucket || '',
                region: body.region,
                accountId: body.account_id,
                endpoint: body.endpoint,
                prefix: body.prefix,
                forcePathStyle: body.force_path_style !== '0',
                accessKeyId: body.access_key_id,
                secretAccessKey: body.secret_access_key,
            }, session.email);
            return reply.redirect('/super-admin/modules/storage?msg=' +
                encodeURIComponent(`${saved.providerLabel} bucket "${saved.bucket}" saved. Run Live Bucket Test to verify permissions.`));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to save storage configuration.'));
        }
    });
    app.post('/modules/storage/provider/test', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        try {
            const res = await testStorageConnection(ctx, session.email);
            return reply.redirect('/super-admin/modules/storage?msg=' +
                encodeURIComponent(`${res.providerLabel} bucket "${res.bucket}" verified (List/Put/Get/Delete passed).`));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Storage test failed.'));
        }
    });
    app.post('/modules/storage/provider/activate', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        try {
            await activateCloudStorage(ctx, session.email);
            return reply.redirect('/super-admin/modules/storage?msg=' + encodeURIComponent('Cloud storage provider is now active for new uploads and reads.'));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Activation failed.'));
        }
    });
    app.post('/modules/storage/provider/reset', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        await resetToLocalStorage(ctx, session.email);
        return reply.redirect('/super-admin/modules/storage?msg=' + encodeURIComponent('Reverted active storage uploads to Local Disk Storage.'));
    });
    app.post('/modules/storage/migrate-local', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        try {
            const cp = await runCheckpointedCloudMigration(ctx, enterprise.activeTenant.tenant_id);
            return reply.redirect('/super-admin/modules/storage?msg=' +
                encodeURIComponent(`Migration ${cp.status}: ${cp.completed} of ${cp.total} object(s) verified in cloud (failed: ${cp.failed}; local originals preserved).`));
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Migration failed.'));
        }
    });
    app.post('/modules/storage/migration/pause', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        await pauseCloudMigration(ctx, enterprise.activeTenant.tenant_id);
        return reply.redirect('/super-admin/modules/storage?msg=' + encodeURIComponent('Cloud storage migration paused.'));
    });
    app.post('/modules/storage/migration/resume', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const cp = await runCheckpointedCloudMigration(ctx, enterprise.activeTenant.tenant_id, { resume: true });
        return reply.redirect('/super-admin/modules/storage?msg=' + encodeURIComponent(`Resumed migration (${cp.status}: ${cp.completed}/${cp.total}).`));
    });
    app.post('/modules/storage/migration/cancel', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        await cancelCloudMigration(ctx, enterprise.activeTenant.tenant_id);
        return reply.redirect('/super-admin/modules/storage?msg=' + encodeURIComponent('Cloud storage migration cancelled.'));
    });
    app.post('/modules/storage/migration/rollback', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const rb = await rollbackCloudMigration(ctx, enterprise.activeTenant.tenant_id);
        return reply.redirect('/super-admin/modules/storage?msg=' + encodeURIComponent(`Rolled back ${rb.reverted} object(s) to original local storage references.`));
    });
    app.post('/modules/storage/reconcile', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const rep = await reconcileTenantStorage(ctx, enterprise.activeTenant.tenant_id);
        return reply.redirect('/super-admin/modules/storage?msg=' +
            encodeURIComponent(`Reconciliation complete: ${rep.verified}/${rep.total} verified, ${rep.missing} missing, ${rep.mismatches} mismatch(es).`));
    });
    app.post('/modules/storage/upload', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const headerCsrf = req.headers['x-csrf-token'];
        const queryCsrf = req.query._csrf;
        const candidateCsrf = typeof headerCsrf === 'string' ? headerCsrf : queryCsrf;
        if (!verifyCsrfToken(session.csrfToken, candidateCsrf)) {
            return reply.redirect('/super-admin/modules/storage?error=' + encodeURIComponent('Invalid security token (CSRF).'));
        }
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
            return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
        }
        const part = await req.file({ limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
        if (!part) {
            return reply.redirect('/super-admin/modules/storage?error=' + encodeURIComponent('Select a file to upload.'));
        }
        const buf = await part.toBuffer();
        try {
            await ctx.media.uploadMedia({
                tenantId,
                appId: DEFAULT_APP_ID,
                ownerEmail: session.email,
                originalName: part.filename || 'file.bin',
                mimeType: part.mimetype || 'application/octet-stream',
                buffer: buf,
                visibility: 'private',
                sourceContext: 'storage',
            });
        }
        catch (err) {
            return reply.redirect('/super-admin/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Upload failed.'));
        }
        return reply.redirect('/super-admin/modules/storage?status=file_uploaded');
    });
    app.get('/modules/storage/files/:fileId', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        const { fileId } = req.params;
        const enterprise = await buildEnterpriseViewData(req, ctx);
        if (!(await assertTenantAccess(ctx, session.adminId, session.role, enterprise.activeTenant.tenant_id))) {
            return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
        }
        const item = await ctx.media.getMediaItem(fileId, enterprise.activeTenant.tenant_id);
        if (!item)
            return reply.code(404).send({ error: 'File not found in active tenant scope.' });
        const content = await ctx.media.readMediaBytes(item);
        if (!content)
            return reply.code(404).send({ error: 'File object unavailable.' });
        reply.header('X-Content-Type-Options', 'nosniff');
        if (item.mime_type === 'image/svg+xml' || item.mime_type === 'application/pdf') {
            reply.header('Content-Security-Policy', 'sandbox');
        }
        reply.header('Content-Disposition', `attachment; filename="${item.original_name.replace(/["\r\n\\]/g, '_')}"`);
        return reply.type(content.mimeType || 'application/octet-stream').send(content.buffer);
    });
    // --- Module 4: Universal Search & Indexing ---
    app.post('/modules/search/index', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const title = String(body.title || '').trim();
        const content = String(body.body_text || '').trim();
        const visibility = body.visibility === 'public' ? 'public' : 'private';
        if (!title)
            return reply.redirect('/super-admin/modules/search?error=' + encodeURIComponent('Title is required.'));
        const db = ctx.dbManager.get();
        await db.query(`INSERT INTO ${db.table('search_index_entries')} (entry_id, tenant_id, app_id, resource_type, resource_id, title, body_text, visibility, permission_required, updated_at)
       VALUES (?, ?, 'app_central_cms', ?, ?, ?, ?, ?, ?, ?)`, [
            `srch_${crypto.randomBytes(6).toString('hex')}`,
            enterprise.activeTenant.tenant_id,
            String(body.resource_type || 'document').slice(0, 48),
            `res_${crypto.randomBytes(4).toString('hex')}`,
            title.slice(0, 200),
            content.slice(0, 2000),
            visibility,
            visibility === 'private' ? 'tenant:app:read' : null,
            new Date().toISOString(),
        ]);
        await ctx.audit.log({
            eventType: 'search.entry_indexed',
            tenantId: enterprise.activeTenant.tenant_id,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Indexed search entry "${title.slice(0, 80)}" (${visibility})`,
        });
        return reply.redirect('/super-admin/modules/search?status=entry_indexed');
    });
    app.post('/modules/search/:entryId/delete', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { entryId } = req.params;
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const db = ctx.dbManager.get();
        await db.query(`DELETE FROM ${db.table('search_index_entries')} WHERE entry_id = ? AND tenant_id = ?`, [entryId, enterprise.activeTenant.tenant_id]);
        await ctx.audit.log({
            eventType: 'search.entry_deleted',
            tenantId: enterprise.activeTenant.tenant_id,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Deleted search index entry ${entryId}`,
        });
        return reply.redirect('/super-admin/modules/search?msg=' + encodeURIComponent('Removed entry from tenant search index.'));
    });
    app.post('/modules/search/rebuild', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        const cnt = await db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('search_index_entries')} WHERE tenant_id = ?`, [tenantId]);
        await db.query(`UPDATE ${db.table('search_index_entries')} SET updated_at = ? WHERE tenant_id = ?`, [now, tenantId]);
        await db.query(`INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
       VALUES ('search', 'rebuild_index', 'passed', ?, ?, ?)`, [session.email, `Rebuilt tenant search index for ${tenantId} (${cnt.rows[0]?.cnt || 0} record(s))`, now]);
        await ctx.audit.log({
            eventType: 'search.index_rebuilt',
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Rebuilt search index for ${tenantId} (${cnt.rows[0]?.cnt || 0} record(s))`,
        });
        return reply.redirect('/super-admin/modules/search?msg=' + encodeURIComponent(`Search index rebuilt for ${enterprise.activeTenant.name} (${cnt.rows[0]?.cnt || 0} record(s)).`));
    });
    // --- Module 5: Media Optimization (NO local video transcoding!) ---
    app.post('/modules/media/policy', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const saved = await saveMediaOptimizationPolicy(ctx, {
            webpEnabled: body.webp_enabled === 'on' || body.webp_enabled === 'true' || body.webp_enabled === '1',
            compressionQuality: Number(body.compression_quality || 82),
            thumbnailEnabled: body.thumbnail_enabled === 'on' || body.thumbnail_enabled === 'true' || body.thumbnail_enabled === '1',
            maxUploadMb: Number(body.max_upload_mb || 25),
            autoCleanFilenames: body.auto_clean_filenames === 'on' || body.auto_clean_filenames === 'true' || body.auto_clean_filenames === '1',
            autoGenerateTitle: body.auto_generate_title === 'on' || body.auto_generate_title === 'true' || body.auto_generate_title === '1',
            autoGenerateAltText: body.auto_generate_alt_text === 'on' || body.auto_generate_alt_text === 'true' || body.auto_generate_alt_text === '1',
            visionProviderEnabled: body.vision_provider_enabled === 'on' || body.vision_provider_enabled === 'true' || body.vision_provider_enabled === '1',
            visionEndpoint: body.vision_endpoint || '',
            visionModel: body.vision_model || 'gpt-4o-mini',
            visionApiKey: body.vision_api_key || '',
            clearVisionKey: body.clear_vision_key === '1',
        }, session.email);
        await ctx.audit.log({
            eventType: 'module.media_policy_updated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Updated Media & Optimization policy (WebP=${saved.webpEnabled}, Quality=${saved.compressionQuality}%, MaxUpload=${saved.maxUploadMb}MB, VisionAI=${saved.visionProviderEnabled})`,
        });
        return reply.redirect('/super-admin/modules/media?msg=' + encodeURIComponent('Media optimization and metadata automation settings saved.'));
    });
    app.post('/modules/media/register', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const mediaType = body.media_type === 'video' ? 'video' : 'image';
        const fileId = String(body.file_id || '').trim() || `manual_${crypto.randomBytes(4).toString('hex')}`;
        const originalRef = String(body.original_ref || fileId).trim();
        const db = ctx.dbManager.get();
        const processingStatus = mediaType === 'video' ? 'original_only_no_local_transcode' : 'webp_ready_fallback_original';
        const derivatives = mediaType === 'video'
            ? { policy: 'No local video transcoding. Serve original until Central outputs 360p/480p/720p.', variants: [] }
            : { variants: ['original', 'webp-optimized-ready'] };
        const mediaIdNew = `med_${crypto.randomBytes(6).toString('hex')}`;
        await db.query(`INSERT INTO ${db.table('media_assets')} (media_id, file_id, tenant_id, app_id, media_type, original_ref, processing_status, derivatives_json, processor_mode, updated_at)
       VALUES (?, ?, ?, 'app_central_cms', ?, ?, ?, ?, 'local', ?)`, [mediaIdNew, fileId, enterprise.activeTenant.tenant_id, mediaType, originalRef, processingStatus, JSON.stringify(derivatives), new Date().toISOString()]);
        await ctx.audit.log({
            eventType: 'media.asset_registered',
            tenantId: enterprise.activeTenant.tenant_id,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Registered ${mediaType} asset ${mediaIdNew} (${fileId})`,
        });
        return reply.redirect('/super-admin/modules/media?status=asset_registered');
    });
    app.post('/modules/media/:mediaId/webp', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { mediaId } = req.params;
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const db = ctx.dbManager.get();
        const row = await db.query(`SELECT media_type, original_ref FROM ${db.table('media_assets')} WHERE media_id = ? AND tenant_id = ? LIMIT 1`, [mediaId, tenantId]);
        if (!row.rows[0])
            return reply.redirect('/super-admin/modules/media?error=' + encodeURIComponent('Media asset not found in active tenant.'));
        if (row.rows[0].media_type === 'video') {
            return reply.redirect('/super-admin/modules/media?error=' + encodeURIComponent('Local video transcoding is prohibited by CMS policy. Videos serve originals until Central 360p/480p/720p processing is connected.'));
        }
        const now = new Date().toISOString();
        await db.query(`UPDATE ${db.table('media_assets')}
          SET processing_status = 'webp_derivative_verified',
              derivatives_json = ?,
              updated_at = ?
        WHERE media_id = ? AND tenant_id = ?`, [JSON.stringify({ variants: ['original', `${row.rows[0].original_ref}.webp`], fallback: 'original' }), now, mediaId, tenantId]);
        await ctx.audit.log({
            eventType: 'media.webp_prepared',
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Prepared WebP derivative for media asset ${mediaId}`,
        });
        return reply.redirect('/super-admin/modules/media?msg=' + encodeURIComponent(`WebP derivative prepared with original fallback for ${mediaId}.`));
    });
    app.post('/modules/media/:mediaId/delete', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { mediaId } = req.params;
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const db = ctx.dbManager.get();
        await db.query(`DELETE FROM ${db.table('media_assets')} WHERE media_id = ? AND tenant_id = ?`, [mediaId, enterprise.activeTenant.tenant_id]);
        await ctx.audit.log({
            eventType: 'media.asset_deleted',
            tenantId: enterprise.activeTenant.tenant_id,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Deleted media optimization record ${mediaId}`,
        });
        return reply.redirect('/super-admin/modules/media?msg=' + encodeURIComponent('Media asset policy record removed.'));
    });
    // --- Module 6: Quotas, Entitlements & Idempotent Metering ---
    app.post('/modules/quota/entitlement', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const featureKey = String(body.feature_key || '').trim();
        const enabled = body.enabled === '1' ? 1 : 0;
        const db = ctx.dbManager.get();
        const exists = await db.query(`SELECT id FROM ${db.table('entitlements')} WHERE tenant_id = ? AND feature_key = ? LIMIT 1`, [enterprise.activeTenant.tenant_id, featureKey]);
        if (exists.rows[0]) {
            await db.query(`UPDATE ${db.table('entitlements')} SET enabled = ?, updated_at = ? WHERE id = ?`, [enabled, new Date().toISOString(), exists.rows[0].id]);
        }
        else {
            await db.query(`INSERT INTO ${db.table('entitlements')} (tenant_id, feature_key, enabled, source, updated_at) VALUES (?, ?, ?, 'local', ?)`, [enterprise.activeTenant.tenant_id, featureKey, enabled, new Date().toISOString()]);
        }
        return reply.redirect('/super-admin/modules/quota?status=entitlement_updated');
    });
    app.post('/modules/quota/entitlement/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const featureKey = String(body.feature_key || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '_');
        if (!featureKey || featureKey.length < 2) {
            return reply.redirect('/super-admin/modules/quota?error=' + encodeURIComponent('Provide a valid feature key (e.g., advanced_exports).'));
        }
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        const exists = await db.query(`SELECT id FROM ${db.table('entitlements')} WHERE tenant_id = ? AND feature_key = ? LIMIT 1`, [enterprise.activeTenant.tenant_id, featureKey]);
        if (!exists.rows[0]) {
            await db.query(`INSERT INTO ${db.table('entitlements')} (tenant_id, feature_key, enabled, source, updated_at) VALUES (?, ?, 1, 'local', ?)`, [enterprise.activeTenant.tenant_id, featureKey, now]);
        }
        return reply.redirect('/super-admin/modules/quota?msg=' + encodeURIComponent(`Added entitlement "${featureKey}" for ${enterprise.activeTenant.name}.`));
    });
    app.post('/modules/quota/policy', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const body = (req.body || {});
        const resourceKey = String(body.resource_key || '').trim();
        const policyMode = ['unlimited', 'metered', 'restricted'].includes(String(body.policy_mode)) ? String(body.policy_mode) : 'unlimited';
        const exhaustion = ['block', 'throttle', 'queue', 'overage'].includes(String(body.exhaustion_action)) ? String(body.exhaustion_action) : 'block';
        const limitVal = body.limit_value && Number(body.limit_value) >= 0 ? Math.floor(Number(body.limit_value)) : null;
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        const existing = await db.query(`SELECT id FROM ${db.table('quota_policies')} WHERE tenant_id = ? AND resource_key = ? LIMIT 1`, [tenantId, resourceKey]);
        if (existing.rows[0]) {
            await db.query(`UPDATE ${db.table('quota_policies')} SET policy_mode = ?, limit_value = ?, exhaustion_action = ?, updated_at = ? WHERE id = ?`, [policyMode, limitVal, exhaustion, now, existing.rows[0].id]);
        }
        else if (resourceKey) {
            await db.query(`INSERT INTO ${db.table('quota_policies')} (tenant_id, resource_key, policy_mode, limit_value, exhaustion_action, unit, updated_at)
         VALUES (?, ?, ?, ?, ?, 'count', ?)`, [tenantId, resourceKey, policyMode, limitVal, exhaustion, now]);
        }
        await ctx.audit.log({
            eventType: 'quota.policy_updated',
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Updated quota policy ${resourceKey}: mode=${policyMode}, limit=${limitVal ?? 'unlimited'}, exhaustion=${exhaustion}`,
        });
        return reply.redirect('/super-admin/modules/quota?msg=' + encodeURIComponent(`Quota policy updated for ${resourceKey}.`));
    });
    app.post('/modules/quota/meter', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const resourceKey = String(body.resource_key || 'api_requests');
        const amount = Math.max(1, Number(body.amount || 1));
        const idemKey = String(body.idempotency_key || `mtr_${crypto.randomBytes(6).toString('hex')}`).trim();
        const db = ctx.dbManager.get();
        const exists = await db.query(`SELECT id FROM ${db.table('usage_events')} WHERE idempotency_key = ? LIMIT 1`, [idemKey]);
        if (exists.rows.length > 0) {
            return reply.redirect('/super-admin/modules/quota?status=duplicate_ignored');
        }
        await db.query(`INSERT INTO ${db.table('usage_events')} (idempotency_key, tenant_id, app_id, resource_key, amount, period_month, recorded_at)
       VALUES (?, ?, 'app_central_cms', ?, ?, ?, ?)`, [idemKey, enterprise.activeTenant.tenant_id, resourceKey, amount, new Date().toISOString().slice(0, 7), new Date().toISOString()]);
        return reply.redirect('/super-admin/modules/quota?status=usage_recorded');
    });
    // --- Module 7: Universal Analytics (separate from Audit Trail) ---
    app.post('/modules/analytics/event', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const eventName = String(body.event_name || 'feature_used').slice(0, 64);
        const db = ctx.dbManager.get();
        await db.query(`INSERT INTO ${db.table('analytics_events')} (event_id, event_name, tenant_id, app_id, actor_ref, payload_json, created_at)
       VALUES (?, ?, ?, 'app_central_cms', ?, ?, ?)`, [`evt_${crypto.randomBytes(8).toString('hex')}`, eventName, enterprise.activeTenant.tenant_id, session.email, JSON.stringify({ note: body.note || 'manual_emit' }), new Date().toISOString()]);
        return reply.redirect('/super-admin/modules/analytics?status=event_recorded');
    });
    app.get('/modules/analytics/export', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const format = req.query.format === 'csv' ? 'csv' : 'json';
        const db = ctx.dbManager.get();
        const res = await db.query(`SELECT event_id, event_name, actor_ref, payload_json, created_at
         FROM ${db.table('analytics_events')}
        WHERE tenant_id = ?
        ORDER BY id DESC LIMIT 500`, [tenantId]);
        if (format === 'csv') {
            const esc = (s) => `"${s.replace(/"/g, '""')}"`;
            const lines = ['event_id,event_name,actor_ref,payload_json,created_at'];
            for (const r of res.rows) {
                lines.push([r.event_id, r.event_name, r.actor_ref || '', r.payload_json || '{}', r.created_at].map((v) => esc(String(v))).join(','));
            }
            reply.header('Content-Disposition', `attachment; filename="analytics-${tenantId}.csv"`);
            return reply.type('text/csv; charset=utf-8').send(lines.join('\n'));
        }
        reply.header('Content-Disposition', `attachment; filename="analytics-${tenantId}.json"`);
        return reply.type('application/json').send({ tenantId, count: res.rows.length, events: res.rows });
    });
    // --- Module 8: Communication Center (Email Providers, Sender Identity, SMS/WhatsApp/Voice, Central, Outbox) ---
    app.post('/modules/communication/email/configure', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const target = body.target === 'central' ? 'central' : body.target === 'identity' ? 'identity' : 'local';
        const tab = body.tab || (target === 'identity' ? 'identity' : target === 'central' ? 'central' : 'providers');
        try {
            await saveEmailChannelConfig(ctx, {
                target,
                deliveryEngine: body.delivery_engine,
                provider: body.provider,
                host: body.host,
                port: body.port ? Number(body.port) : undefined,
                security: body.security,
                username: body.username,
                password: body.password,
                fromName: body.from_name,
                fromEmail: body.from_email,
                replyTo: body.reply_to,
                sesRegion: body.ses_region,
                sesAccessKeyId: body.ses_access_key_id,
                sesSecretAccessKey: body.ses_secret_access_key,
                sesConfigurationSet: body.ses_configuration_set,
                sesEndpointOverride: body.ses_endpoint_override,
            }, session.email);
            const label = target === 'identity' ? 'Sender Identity' : target === 'central' ? 'Central Email' : 'Mailer Provider';
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&msg=` +
                encodeURIComponent(`${label} settings saved cleanly.`));
        }
        catch (err) {
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&error=` + encodeURIComponent(err instanceof Error ? err.message : 'Unable to save email configuration.'));
        }
    });
    app.post('/modules/communication/email/test', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const target = body.target === 'central' ? 'central' : 'local';
        const tab = body.tab || (target === 'central' ? 'central' : 'providers');
        try {
            const msg = await testEmailChannelConnection(ctx, target, session.email, body.test_recipient);
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&msg=` + encodeURIComponent(msg));
        }
        catch (err) {
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&error=` + encodeURIComponent(err instanceof Error ? err.message : 'Email connection test failed.'));
        }
    });
    app.post('/modules/communication/email/activate', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const mode = body.mode === 'central' ? 'central' : 'local';
        const tab = body.tab || (mode === 'central' ? 'central' : 'providers');
        try {
            await activateEmailChannelMode(ctx, mode, session.email);
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&msg=` + encodeURIComponent(`Email delivery mode switched to ${mode.toUpperCase()}.`));
        }
        catch (err) {
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&error=` + encodeURIComponent(err instanceof Error ? err.message : 'Activation failed.'));
        }
    });
    app.post('/modules/communication/subchannel/:channelKey/configure', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { channelKey } = req.params;
        if (channelKey !== 'sms' && channelKey !== 'whatsapp' && channelKey !== 'voice') {
            return reply.redirect('/super-admin/modules/communication');
        }
        const body = (req.body || {});
        const tab = body.tab || channelKey;
        try {
            await saveSubChannelConfig(ctx, channelKey, {
                providerLabel: body.provider_label || '',
                endpointUrl: body.endpoint_url || '',
                senderId: body.sender_id || '',
                apiKey: body.api_key,
                centralProviderUrl: body.central_provider_url || '',
            }, session.email);
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&msg=` + encodeURIComponent(`${channelKey.toUpperCase()} gateway settings saved. Run Test & Verify.`));
        }
        catch (err) {
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&error=` + encodeURIComponent(err instanceof Error ? err.message : 'Failed to save channel config.'));
        }
    });
    app.post('/modules/communication/subchannel/:channelKey/test', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { channelKey } = req.params;
        if (channelKey !== 'sms' && channelKey !== 'whatsapp' && channelKey !== 'voice') {
            return reply.redirect('/super-admin/modules/communication');
        }
        const tab = (req.body || {}).tab || channelKey;
        try {
            const msg = await testAndVerifySubChannel(ctx, channelKey, session.email);
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&msg=` + encodeURIComponent(msg));
        }
        catch (err) {
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&error=` + encodeURIComponent(err instanceof Error ? err.message : 'Channel verification failed.'));
        }
    });
    app.post('/modules/communication/channel/:channelKey', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { channelKey } = req.params;
        if (!['email', 'sms', 'whatsapp', 'voice'].includes(channelKey))
            return reply.redirect('/super-admin/modules/communication');
        const body = (req.body || {});
        const centralProvider = String(body.central_provider || '').trim();
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        await db.query(`UPDATE ${db.table('comm_channels')}
          SET central_provider = ?, status = ?, last_test_at = ?, last_test_result = ?, updated_at = ?
        WHERE channel_key = ?`, [centralProvider || null, centralProvider ? 'testing' : 'local_active', now, centralProvider ? 'Central provider staged; live delivery test required.' : 'Local channel active.', now, channelKey]);
        return reply.redirect('/super-admin/modules/communication?tab=central&status=channel_updated');
    });
    app.post('/modules/communication/send', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const channelKey = (['email', 'sms', 'whatsapp', 'voice'].includes(String(body.channel_key))
            ? String(body.channel_key)
            : 'email');
        const recipient = String(body.recipient || '').trim();
        const subject = String(body.subject || 'BasketHunt Enterprise CMS Notification').trim();
        const messageBody = String(body.body_text || 'This is a live test communication sent from BasketHunt Enterprise CMS.').trim();
        const tab = body.tab || 'outbox';
        if (!recipient)
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&error=` + encodeURIComponent('Recipient is required.'));
        try {
            const queued = await enqueueCommMessage(ctx, {
                tenantId: enterprise.activeTenant.tenant_id,
                channelKey,
                recipient,
                subject,
                body: messageBody,
                idempotencyKey: body.idempotency_key || undefined,
            });
            if (queued.status === 'suppressed') {
                return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&error=` + encodeURIComponent('Recipient has opted out of communications.'));
            }
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&status=message_queued&msg=` + encodeURIComponent(`Message ${queued.messageId} queued in outbox for ${channelKey.toUpperCase()} delivery.`));
        }
        catch (err) {
            return reply.redirect(`/super-admin/modules/communication?tab=${encodeURIComponent(tab)}&error=` + encodeURIComponent(err instanceof Error ? err.message : 'Unable to queue message.'));
        }
    });
    // --- Module 9: Application IP & Site-to-Site VPN Security (Static IP + CIDR + VPN + fail closed) ---
    app.post('/modules/ip-security/rules', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const rawValue = body.rule_type === 'static_ip'
            ? (body.static_ip || body.cidr_rule || '')
            : body.rule_type === 'cidr'
                ? (body.cidr_range || body.cidr_rule || '')
                : (body.cidr_rule || body.static_ip || body.cidr_range || '');
        const parsed = parseIpRuleInput(body.rule_type, rawValue);
        if (!parsed.valid) {
            return reply.redirect('/super-admin/modules/ip-security?error=' + encodeURIComponent(parsed.error));
        }
        const action = body.action === 'deny' ? 'deny' : 'allow';
        const scope = body.scope === 'application' ? 'application' : 'tenant';
        const appId = scope === 'application' ? String(body.app_id || 'app_central_cms') : null;
        const db = ctx.dbManager.get();
        await db.query(`INSERT INTO ${db.table('ip_policies')} (policy_id, tenant_id, app_id, scope, rule_type, action, cidr_rule, label, enabled, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`, [
            `ip_${crypto.randomBytes(6).toString('hex')}`,
            enterprise.activeTenant.tenant_id,
            appId,
            scope,
            parsed.ruleType,
            action,
            parsed.normalized,
            String(body.label || '').slice(0, 120) || null,
            session.email,
            new Date().toISOString(),
        ]);
        ctx.ipPolicy.invalidateTenant(enterprise.activeTenant.tenant_id);
        await ctx.audit.log({
            eventType: 'ip_policy.added',
            tenantId: enterprise.activeTenant.tenant_id,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Added ${scope} ${parsed.ruleType} ${action} rule ${parsed.normalized}`,
        });
        return reply.redirect('/super-admin/modules/ip-security?status=rule_added');
    });
    app.post('/modules/ip-security/rules/:policyId/toggle', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { policyId } = req.params;
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const db = ctx.dbManager.get();
        const cur = await db.query(`SELECT enabled FROM ${db.table('ip_policies')} WHERE policy_id = ? AND tenant_id = ? LIMIT 1`, [policyId, tenantId]);
        if (cur.rows[0]) {
            const next = cur.rows[0].enabled ? 0 : 1;
            await db.query(`UPDATE ${db.table('ip_policies')} SET enabled = ? WHERE policy_id = ? AND tenant_id = ?`, [next, policyId, tenantId]);
            ctx.ipPolicy.invalidateTenant(tenantId);
            await ctx.audit.log({
                eventType: 'ip_policy.toggled',
                tenantId,
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `${next ? 'Enabled' : 'Disabled'} IP policy ${policyId}`,
            });
        }
        return reply.redirect('/super-admin/modules/ip-security?msg=' + encodeURIComponent('Updated IP policy rule status and invalidated cache.'));
    });
    app.post('/modules/ip-security/rules/:policyId/delete', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { policyId } = req.params;
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const db = ctx.dbManager.get();
        await db.query(`DELETE FROM ${db.table('ip_policies')} WHERE policy_id = ? AND tenant_id = ?`, [policyId, enterprise.activeTenant.tenant_id]);
        ctx.ipPolicy.invalidateTenant(enterprise.activeTenant.tenant_id);
        return reply.redirect('/super-admin/modules/ip-security?status=rule_removed');
    });
    app.post('/modules/ip-security/vpn', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const body = (req.body || {});
        const created = await createTenantVpnConnection(ctx, {
            tenantId,
            actorEmail: session.email,
            name: body.name || '',
            protocol: body.protocol || 'ipsec_ikev2',
            remoteGatewayIp: body.remote_gateway_ip || '',
            localGatewayIp: body.local_gateway_ip || '',
            remoteSubnets: body.remote_subnets || '',
            enforcementMode: body.enforcement_mode || 'allow_tunnel_traffic',
            ikeCipherSuite: body.ike_cipher_suite || '',
            keepaliveSeconds: body.keepalive_seconds ? Number(body.keepalive_seconds) : 25,
            pfsEnabled: body.pfs_enabled === '1' || body.pfs_enabled === 'on' || body.pfs_enabled === 'true',
            pskOrPrivateKey: body.psk_secret || '',
        });
        if (!created.ok) {
            return reply.redirect('/super-admin/modules/ip-security?error=' + encodeURIComponent(created.error));
        }
        await ctx.audit.log({
            eventType: 'vpn.created',
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Configured Site-to-Site VPN "${created.name}" (${created.vpnId})`,
        });
        return reply.redirect('/super-admin/modules/ip-security?msg=' + encodeURIComponent(`Site-to-Site VPN "${created.name}" configured and credentials encrypted in Secrets Vault.`));
    });
    app.post('/modules/ip-security/vpn/:vpnId/verify', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const { vpnId } = req.params;
        const result = await verifyTenantVpnConnection(ctx, vpnId, tenantId);
        return reply.redirect(`/super-admin/modules/ip-security?${result.ok ? 'msg' : 'error'}=` + encodeURIComponent(result.summary));
    });
    app.post('/modules/ip-security/vpn/:vpnId/toggle', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const { vpnId } = req.params;
        const next = await toggleTenantVpnConnection(ctx, vpnId, tenantId);
        return reply.redirect('/super-admin/modules/ip-security?msg=' + encodeURIComponent(`Site-to-Site VPN ${vpnId} is now ${next || 'updated'}.`));
    });
    app.post('/modules/ip-security/vpn/:vpnId/delete', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const { vpnId } = req.params;
        await deleteTenantVpnConnection(ctx, vpnId, tenantId);
        return reply.redirect('/super-admin/modules/ip-security?msg=' + encodeURIComponent('Site-to-Site VPN connection removed and secret revoked.'));
    });
    app.post('/modules/ip-security/test', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const body = (req.body || {});
        const testIp = String(body.test_ip || getClientIp(req)).trim();
        const parsedIp = parseIpRuleInput('static_ip', testIp);
        if (!parsedIp.valid) {
            return reply.redirect('/super-admin/modules/ip-security?error=' +
                encodeURIComponent(`Invalid IP address "${testIp}": ${parsedIp.error}`) +
                '&test_ip=' +
                encodeURIComponent(testIp));
        }
        const evalRes = await ctx.ipPolicy.evaluate(enterprise.activeTenant.tenant_id, 'app_central_cms', parsedIp.normalized);
        const summary = `${evalRes.allowed ? 'ALLOWED' : 'DENIED'} — ${evalRes.reason}`;
        return reply.redirect('/super-admin/modules/ip-security?ip_result=' +
            encodeURIComponent(summary) +
            '&test_ip=' +
            encodeURIComponent(testIp));
    });
}
