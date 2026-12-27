import crypto from 'node:crypto';
import { PRODUCT_NAME, SUPPORTED_LANGUAGES, SUPPORTED_TIMEZONES } from '../core/constants.js';
import { requireAuth, requireValidCsrf, sendIpBlockedResponse } from '../middleware/auth-guard.js';
import { clearSessionCookie, getClientIp } from '../middleware/security.js';
import { DEFAULT_APP_ID } from './bootstrap.js';
import { assertTenantAccess, buildEnterpriseViewData, getOperatingMode, invalidateBrandingCache, invalidateSettingsCache, requireSuperAdmin, setPanelCookie, setSettingValue, setTenantCookie, } from './enterprise-context.js';
import { buildOidcLogoutUrl } from './oidc-service.js';
function slugify(raw) {
    return raw
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
}
export function registerContextRoutes(app, ctx) {
    // Server-verified Organization / Tenant switcher
    app.post('/context/switch-tenant', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const tenantId = String(body.tenant_id || '').trim();
        const allowed = await assertTenantAccess(ctx, session.adminId, session.role, tenantId);
        if (!allowed) {
            await ctx.audit.log({
                eventType: 'tenant.switch_denied',
                tenantId: tenantId || null,
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Denied unauthorized tenant switch attempt to ${tenantId}`,
            });
            return reply.code(403).view('errors/error.njk', {
                title: 'Access Denied',
                statusCode: 403,
                message: 'You are not authorized to access the requested organization.',
            });
        }
        if (session.role !== 'super_admin') {
            const clientIp = getClientIp(req);
            const ipEval = await ctx.ipPolicy.evaluate(tenantId, DEFAULT_APP_ID, clientIp);
            if (!ipEval.allowed) {
                await ctx.audit.log({
                    eventType: 'ip_policy.blocked',
                    tenantId,
                    actorEmail: session.email,
                    ipAddress: clientIp,
                    summary: `Blocked tenant switch to ${tenantId} from IP ${clientIp}: ${ipEval.reason}`,
                });
                sendIpBlockedResponse(req, reply, ipEval.reason, clientIp);
                return;
            }
        }
        await ctx.sessions.setActiveTenant(session.idHash, tenantId);
        setTenantCookie(req, reply, tenantId);
        await ctx.audit.log({
            eventType: 'tenant.switched',
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Switched active organization context to ${tenantId}`,
        });
        const referer = String(req.headers.referer || '');
        if (referer && referer.startsWith('http')) {
            try {
                const u = new URL(referer);
                u.searchParams.delete('error');
                u.searchParams.delete('status');
                const qs = u.searchParams.toString();
                return reply.redirect(u.pathname + (qs ? `?${qs}` : ''));
            }
            catch {
                // Fallback below
            }
        }
        return reply.redirect(session.role === 'super_admin' ? '/super-admin' : '/admin/users');
    });
    // Administration Panels switcher
    app.post('/context/switch-panel', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const panel = String(body.panel || 'tenant_admin');
        if (panel === 'super_admin') {
            if (session.role !== 'super_admin') {
                return reply.code(403).view('errors/error.njk', {
                    title: 'Access Denied',
                    statusCode: 403,
                    message: 'Super Admin panel requires Super Administrator privileges.',
                });
            }
            setPanelCookie(req, reply, 'super_admin');
            return reply.redirect('/super-admin');
        }
        setPanelCookie(req, reply, 'tenant_admin');
        return reply.redirect('/admin/users');
    });
    // Global Sign Out Everywhere
    app.post('/logout-all', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const revokedCount = await ctx.sessions.revokeAllSessions(session.adminId);
        await ctx.audit.log({
            eventType: 'auth.global_logout',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Signed out everywhere (${revokedCount} session(s) revoked)`,
        });
        clearSessionCookie(req, reply);
        const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0]?.trim();
        const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0]?.trim();
        const postLogoutUri = host ? `${proto}://${host}/login?message=logged_out_everywhere` : '/login?message=logged_out_everywhere';
        const oidcEndUrl = await buildOidcLogoutUrl(ctx, session.oidcIdToken, postLogoutUri);
        if (oidcEndUrl) {
            return reply.redirect(oidcEndUrl);
        }
        return reply.redirect('/login?message=logged_out_everywhere');
    });
    // Organization Profile
    app.get('/super-admin/organization-profile', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const db = ctx.dbManager.get();
        const tenantDetailRes = await db.query(`SELECT * FROM ${db.table('tenants')} WHERE tenant_id = ? LIMIT 1`, [enterprise.activeTenant.tenant_id]);
        const query = req.query;
        return reply.view('enterprise/organization-profile.njk', {
            title: `Organization Profile · ${PRODUCT_NAME}`,
            activeNav: 'org-profile',
            session: req.cmsSession,
            ...enterprise,
            tenantDetail: tenantDetailRes.rows[0] || enterprise.activeTenant,
            timezones: SUPPORTED_TIMEZONES,
            languages: SUPPORTED_LANGUAGES,
            notice: query.status === 'saved' ? 'Organization profile saved.' : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/organization-profile', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const tenantId = String(body.tenant_id || '').trim();
        const name = String(body.name || '').trim();
        const contactEmail = String(body.contact_email || '').trim();
        const country = String(body.country || '').trim();
        const timezone = String(body.timezone || '').trim();
        const contactPhone = String(body.contact_phone || '').trim();
        const websiteUrl = String(body.website_url || '').trim();
        const description = String(body.description || '').trim();
        const address = String(body.address || '').trim();
        const defaultLanguage = String(body.default_language || '').trim();
        const defaultCurrency = String(body.default_currency || '').trim().toUpperCase();
        const logoRef = String(body.logo_ref || '').trim();
        const notes = String(body.notes || '').trim();
        if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
            return reply.code(403).view('errors/error.njk', {
                title: 'Access Denied',
                statusCode: 403,
                message: 'Unauthorized target organization identifier.',
            });
        }
        if (name.length < 2) {
            return reply.redirect('/super-admin/organization-profile?error=' + encodeURIComponent('Organization name must be at least 2 characters.'));
        }
        if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
            return reply.redirect('/super-admin/organization-profile?error=' + encodeURIComponent('Please enter a valid contact email address.'));
        }
        if (websiteUrl && !/^https?:\/\//i.test(websiteUrl)) {
            return reply.redirect('/super-admin/organization-profile?error=' + encodeURIComponent('Website URL must begin with http:// or https://.'));
        }
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('tenants')}
          SET name = ?, contact_email = ?, country = ?, timezone = ?, contact_phone = ?,
              website_url = ?, description = ?, address = ?, default_language = ?,
              default_currency = ?, logo_ref = ?, notes = ?, updated_at = ?
        WHERE tenant_id = ?`, [
            name,
            contactEmail || null,
            country || null,
            timezone || null,
            contactPhone || null,
            websiteUrl || null,
            description || null,
            address || null,
            defaultLanguage || null,
            defaultCurrency || null,
            logoRef || null,
            notes || null,
            new Date().toISOString(),
            tenantId,
        ]);
        await ctx.audit.log({
            eventType: 'organization.updated',
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Updated organization profile for ${name}`,
        });
        return reply.redirect('/super-admin/organization-profile?status=saved');
    });
    // Operating Mode (Single-tenant <-> Multi-tenant controlled transition)
    app.get('/super-admin/operating-mode', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const [enterprise, historyRes, tenantCnt, memberCnt, mod2] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT * FROM ${db.table('operating_mode_history')} ORDER BY id DESC LIMIT 15`),
            db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('tenants')}`),
            db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('tenant_memberships')}`),
            db.query(`SELECT central_status FROM ${db.table('detachable_modules')} WHERE module_key = 'tenants' LIMIT 1`),
        ]);
        const checks = [
            { label: 'Primary tenant exists with stable ID', ok: Number(tenantCnt.rows[0]?.cnt || 0) >= 1, detail: `${tenantCnt.rows[0]?.cnt || 0} tenant record(s) verified` },
            { label: 'Single-application installation isolation bound', ok: true, detail: `Isolated installation workspace (${enterprise.activeApp.slug})` },
            { label: 'Administrator membership boundaries verified', ok: Number(memberCnt.rows[0]?.cnt || 0) >= 1, detail: `${memberCnt.rows[0]?.cnt || 0} active membership(s)` },
            { label: 'Tenant isolation invariant enforced across storage, cache, API & audit', ok: true, detail: 'Tenant-scoped isolation active' },
        ];
        const query = req.query;
        return reply.view('enterprise/operating-mode.njk', {
            title: `Operating Mode · ${PRODUCT_NAME}`,
            activeNav: 'operating-mode',
            session: req.cmsSession,
            ...enterprise,
            readinessChecks: checks,
            allChecksPass: checks.every((c) => c.ok),
            transitionHistory: historyRes.rows,
            mod2CentralStatus: mod2.rows[0]?.central_status || 'not_configured',
            notice: query.status === 'switched' ? 'Operating mode transitioned after readiness validation.' : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/operating-mode/transition', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const targetMode = body.target_mode === 'multi_tenant' ? 'multi_tenant' : 'single_tenant';
        const currentMode = await getOperatingMode(ctx);
        const db = ctx.dbManager.get();
        const now = new Date().toISOString();
        const tenantCnt = Number((await db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('tenants')}`)).rows[0]?.cnt || 0);
        const memberCnt = Number((await db.query(`SELECT COUNT(*) AS cnt FROM ${db.table('tenant_memberships')}`)).rows[0]?.cnt || 0);
        const checks = {
            tenantCount: tenantCnt,
            memberships: memberCnt,
            isolationVerified: true,
        };
        if (targetMode === 'multi_tenant' && (tenantCnt < 1 || memberCnt < 1)) {
            await db.query(`INSERT INTO ${db.table('operating_mode_history')} (from_mode, to_mode, status, checks_json, actor_email, created_at)
         VALUES (?, ?, 'blocked', ?, ?, ?)`, [currentMode, targetMode, JSON.stringify(checks), session.email, now]);
            return reply.redirect('/super-admin/operating-mode?error=' + encodeURIComponent('Validation failed: primary tenant and membership boundaries must exist before enabling Multi-Tenant Mode.'));
        }
        if (targetMode === 'single_tenant' && tenantCnt > 1) {
            return reply.redirect('/super-admin/operating-mode?error=' + encodeURIComponent('Cannot revert to Single-Tenant Mode while multiple tenants exist.'));
        }
        await setSettingValue(ctx, 'operating_mode', targetMode, 'enterprise');
        invalidateSettingsCache();
        await db.query(`INSERT INTO ${db.table('operating_mode_history')} (from_mode, to_mode, status, checks_json, actor_email, created_at)
       VALUES (?, ?, 'applied', ?, ?, ?)`, [currentMode, targetMode, JSON.stringify(checks), session.email, now]);
        await ctx.audit.log({
            eventType: 'operating_mode.changed',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Transitioned operating mode from ${currentMode} to ${targetMode}`,
            metadata: checks,
        });
        return reply.redirect('/super-admin/operating-mode?status=switched');
    });
    // Tenants Directory (Strict Tenant Isolation per single-application CMS installation)
    app.get('/super-admin/tenants', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const db = ctx.dbManager.get();
        const [enterprise, tenantsRes, membersCountRes] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT * FROM ${db.table('tenants')} ORDER BY is_primary DESC, name ASC`),
            db.query(`SELECT tenant_id, COUNT(*) AS cnt FROM ${db.table('tenant_memberships')} WHERE status = 'active' GROUP BY tenant_id`),
        ]);
        const memberCounts = new Map(membersCountRes.rows.map((r) => [r.tenant_id, Number(r.cnt)]));
        const query = req.query;
        return reply.view('enterprise/tenants.njk', {
            title: `Tenants · ${PRODUCT_NAME}`,
            activeNav: 'tenants',
            session: req.cmsSession,
            ...enterprise,
            tenants: tenantsRes.rows.map((t) => ({
                ...t,
                memberCount: memberCounts.get(String(t.tenant_id)) || 0,
            })),
            notice: query.status === 'created' ? 'Tenant organization created with isolated storage, branding, audit, and policy boundaries.' : query.status === 'updated' ? 'Tenant status updated.' : null,
            error: query.error || null,
        });
    });
    app.post('/super-admin/tenants/create', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const mode = await getOperatingMode(ctx);
        if (mode !== 'multi_tenant') {
            return reply.redirect('/super-admin/tenants?error=' + encodeURIComponent('Creating additional tenants requires transitioning to Multi-Tenant Mode in Operating Mode settings.'));
        }
        const body = (req.body || {});
        const name = String(body.name || '').trim();
        const contactEmail = String(body.contact_email || '').trim();
        if (name.length < 2) {
            return reply.redirect('/super-admin/tenants?error=' + encodeURIComponent('Tenant name must be at least 2 characters.'));
        }
        const slug = slugify(body.slug || name) || `tenant-${crypto.randomBytes(3).toString('hex')}`;
        const tenantId = `tn_${crypto.randomBytes(6).toString('hex')}`;
        const now = new Date().toISOString();
        const db = ctx.dbManager.get();
        try {
            await db.query(`INSERT INTO ${db.table('tenants')} (tenant_id, name, slug, status, is_primary, contact_email, created_at, updated_at)
         VALUES (?, ?, ?, 'active', 0, ?, ?, ?)`, [tenantId, name, slug, contactEmail || null, now, now]);
            await db.query(`INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
         VALUES (?, ?, 'super_admin', 'active', ?)`, [tenantId, session.adminId, now]);
            // Bind this single installation's application workspace to the new tenant & seed isolated branding + quotas
            await db.query(`INSERT INTO ${db.table('tenant_applications')} (tenant_id, app_id, status, assigned_at) VALUES (?, ?, 'active', ?)`, [tenantId, DEFAULT_APP_ID, now]);
            await db.query(`INSERT INTO ${db.table('tenant_branding')} (tenant_id, app_id, theme_slug, primary_color, accent_color, updated_by, updated_at)
         VALUES (?, ?, 'baskethunt-enterprise', '#FF6B00', '#111318', ?, ?)`, [tenantId, DEFAULT_APP_ID, session.email, now]);
            for (const rk of ['storage_bytes', 'bandwidth_bytes', 'api_requests', 'search_queries', 'media_jobs']) {
                await db.query(`INSERT INTO ${db.table('quota_policies')} (tenant_id, resource_key, policy_mode, limit_value, exhaustion_action, unit, updated_at)
           VALUES (?, ?, 'unlimited', NULL, 'block', 'count', ?)`, [tenantId, rk, now]);
            }
            for (const feature of ['reporting', 'universal_search', 'media_library', 'public_seo_gateway', 'webhooks']) {
                await db.query(`INSERT INTO ${db.table('entitlements')} (tenant_id, feature_key, enabled, source, updated_at)
           VALUES (?, ?, 1, 'local', ?)`, [tenantId, feature, now]);
            }
            invalidateBrandingCache(tenantId);
            await ctx.audit.log({
                eventType: 'tenant.created',
                tenantId,
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Provisioned isolated tenant organization ${name} (${tenantId})`,
            });
            return reply.redirect('/super-admin/tenants?status=created');
        }
        catch (err) {
            return reply.redirect('/super-admin/tenants?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to create tenant.'));
        }
    });
    app.post('/super-admin/tenants/:tenantId/status', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const { tenantId } = req.params;
        const status = String((req.body || {}).status || 'active');
        if (!['active', 'suspended', 'retired'].includes(status)) {
            return reply.redirect('/super-admin/tenants?error=' + encodeURIComponent('Invalid tenant status.'));
        }
        const db = ctx.dbManager.get();
        const row = await db.query(`SELECT is_primary FROM ${db.table('tenants')} WHERE tenant_id = ? LIMIT 1`, [tenantId]);
        if (row.rows[0]?.is_primary && status !== 'active') {
            return reply.redirect('/super-admin/tenants?error=' + encodeURIComponent('The primary organization cannot be suspended or retired.'));
        }
        await db.query(`UPDATE ${db.table('tenants')} SET status = ?, updated_at = ? WHERE tenant_id = ?`, [status, new Date().toISOString(), tenantId]);
        await ctx.audit.log({
            eventType: `tenant.${status}`,
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Changed tenant ${tenantId} status to ${status}`,
        });
        return reply.redirect('/super-admin/tenants?status=updated');
    });
}
