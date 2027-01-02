import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import type { AppContext } from '../core/app-context.js';
import { PRODUCT_NAME } from '../core/constants.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp } from '../middleware/security.js';
import { assertTenantAccess, buildEnterpriseViewData } from './enterprise-context.js';
import { parseIpRuleInput } from './ip-policy.js';
import { executeGovernedPluginOperation } from './plugin-sdk.js';
import { requirePermission } from './rbac-service.js';
import {
  canAccessWidget,
  resolveEffectiveWidgets,
} from './dashboard-widget-service.js';
import {
  DASHBOARD_WIDGET_SIZES,
  globalDashboardWidgetRegistry,
  type DashboardWidgetSize,
} from './dashboard-widget-registry.js';
import {
  createTenantVpnConnection,
  deleteTenantVpnConnection,
  listTenantVpnConnections,
  toggleTenantVpnConnection,
  verifyTenantVpnConnection,
} from './vpn-service.js';

/**
 * Isolated Tenant Administrator / Application Admin panel.
 * Keeps plugin workspaces separate from per-tenant
 * governance (Users & Roles, Theme & Branding, IP & VPN Security, Audit History, Settings).
 * Every view and mutation is strictly scoped & verified against activeTenant.tenant_id.
 */
export function registerTenantAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  const renderTenantSection = async (
    req: FastifyRequest,
    reply: FastifyReply,
    section: string,
    activeNav: string,
    title: string,
    extra: Record<string, unknown> = {}
  ) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;

    const hasTenantAccess =
      session.role === 'super_admin'
        ? await assertTenantAccess(ctx, session.adminId, session.role, tenantId)
        : enterprise.authorizedTenants.some((t) => t.tenant_id === tenantId && t.status === 'active');
    if (!hasTenantAccess) {
      return reply.code(403).view('errors/error.njk', {
        title: 'Access Denied',
        statusCode: 403,
        message: 'You are not authorized to access this tenant workspace.',
      });
    }

    const db = ctx.dbManager.get();

    // Enforce tenant IP + Site-to-Site VPN policy (fail closed on policy evaluation error)
    const clientIp = getClientIp(req);
    const ipEval = await ctx.ipPolicy.evaluate(tenantId, 'app_central_cms', clientIp);
    if (!ipEval.allowed && session.role !== 'super_admin') {
      return reply.code(403).view('errors/error.njk', {
        title: 'Access Restricted',
        statusCode: 403,
        message: ipEval.reason || 'Access to this protected application resource is restricted by IP/VPN security policy.',
      });
    }

    // Server-side pagination & search parameters (no hardcoded truncation; every authorized record remains accessible)
    const query = req.query as {
      status?: string;
      error?: string;
      msg?: string;
      ip_result?: string;
      page?: string;
      per_page?: string;
      q?: string;
    };
    const page = Math.max(1, Number.parseInt(String(query.page || '1'), 10) || 1);
    const perPage = Math.max(10, Math.min(100, Number.parseInt(String(query.per_page || '50'), 10) || 50));
    const offset = (page - 1) * perPage;
    const search = String(query.q || '').trim().slice(0, 120);
    const likeSearch = search ? `%${search}%` : '';

    // Load only data required for the active tab (DB-10)
    const needUsers = section === 'users';
    const needThemes = section === 'branding';
    const needSecurity = section === 'ip';
    const needAudits = section === 'audit';

    let usersRows: Record<string, unknown>[] = [];
    let usersTotal = 0;
    let themesRows: Record<string, unknown>[] = [];
    let rulesRows: Record<string, unknown>[] = [];
    let rulesTotal = 0;
    let vpnConnections: Awaited<ReturnType<typeof listTenantVpnConnections>> = [];
    let auditsRows: Awaited<ReturnType<typeof ctx.audit.listRecentForTenant>> = [];
    let auditsTotal = 0;

    if (needUsers) {
      const whereSearch = search ? ` AND (a.full_name LIKE ? OR a.email LIKE ? OR tm.role_slug LIKE ?)` : '';
      const searchParams = search ? [likeSearch, likeSearch, likeSearch] : [];
      const [cntRes, listRes] = await Promise.all([
        db.query<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt
             FROM ${db.table('tenant_memberships')} tm
             JOIN ${db.table('administrators')} a ON a.id = tm.admin_id
            WHERE tm.tenant_id = ?${whereSearch}`,
          [tenantId, ...searchParams]
        ),
        db.query(
          `SELECT a.id, a.full_name, a.email, a.status, tm.role_slug
             FROM ${db.table('tenant_memberships')} tm
             JOIN ${db.table('administrators')} a ON a.id = tm.admin_id
            WHERE tm.tenant_id = ?${whereSearch}
            ORDER BY a.id ASC
            LIMIT ? OFFSET ?`,
          [tenantId, ...searchParams, perPage, offset]
        ),
      ]);
      usersTotal = Number(cntRes.rows[0]?.cnt || 0);
      usersRows = listRes.rows;
    } else if (needThemes) {
      const whereSearch = search ? ` AND (name LIKE ? OR slug LIKE ?)` : '';
      const searchParams = search ? [likeSearch, likeSearch] : [];
      const [cntRes, listRes] = await Promise.all([
        db.query<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM ${db.table('themes')} WHERE status = 'published'${whereSearch}`,
          searchParams
        ),
        db.query<{ slug: string; name: string; version: string }>(
          `SELECT slug, name, version FROM ${db.table('themes')} WHERE status = 'published'${whereSearch} ORDER BY is_default DESC, name ASC LIMIT ? OFFSET ?`,
          [...searchParams, perPage, offset]
        ),
      ]);
      themesRows = listRes.rows;
      const selectedSlug = enterprise.activeBranding?.theme_slug;
      if (selectedSlug && !themesRows.some((t) => t.slug === selectedSlug)) {
        const cur = await db.query<{ slug: string; name: string; version: string }>(
          `SELECT slug, name, version FROM ${db.table('themes')} WHERE slug = ? LIMIT 1`,
          [selectedSlug]
        );
        if (cur.rows[0]) themesRows.unshift(cur.rows[0]);
      }
      usersTotal = Number(cntRes.rows[0]?.cnt || 0);
    } else if (needSecurity) {
      const whereSearch = search ? ` AND (cidr_rule LIKE ? OR COALESCE(label, '') LIKE ? OR action LIKE ?)` : '';
      const searchParams = search ? [likeSearch, likeSearch, likeSearch] : [];
      const [cntRes, listRes, vpns] = await Promise.all([
        db.query<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM ${db.table('ip_policies')} WHERE tenant_id = ?${whereSearch}`,
          [tenantId, ...searchParams]
        ),
        db.query(
          `SELECT * FROM ${db.table('ip_policies')} WHERE tenant_id = ?${whereSearch} ORDER BY scope DESC, id ASC LIMIT ? OFFSET ?`,
          [tenantId, ...searchParams, perPage, offset]
        ),
        listTenantVpnConnections(ctx, tenantId),
      ]);
      rulesTotal = Number(cntRes.rows[0]?.cnt || 0);
      rulesRows = listRes.rows;
      vpnConnections = vpns;
    } else if (needAudits) {
      const whereSearch = search ? ` AND (event_type LIKE ? OR COALESCE(actor_email, '') LIKE ? OR COALESCE(summary, '') LIKE ?)` : '';
      const searchParams = search ? [likeSearch, likeSearch, likeSearch] : [];
      const [cntRes, listRes] = await Promise.all([
        db.query<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM ${db.table('audit_logs')} WHERE tenant_id = ?${whereSearch}`,
          [tenantId, ...searchParams]
        ),
        db.query(
          `SELECT id, event_type, tenant_id, actor_email, ip_address, summary, metadata_json, created_at
             FROM ${db.table('audit_logs')}
            WHERE tenant_id = ?${whereSearch}
            ORDER BY id DESC
            LIMIT ? OFFSET ?`,
          [tenantId, ...searchParams, perPage, offset]
        ),
      ]);
      auditsTotal = Number(cntRes.rows[0]?.cnt || 0);
      auditsRows = listRes.rows as unknown as typeof auditsRows;
    }

    const totalItems = needUsers ? usersTotal : needThemes ? usersTotal : needSecurity ? rulesTotal : needAudits ? auditsTotal : themesRows.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
    const statusMessages: Record<string, string> = {
      saved: 'Settings saved.',
      asset_uploaded: 'Branding logo/icon updated.',
      asset_reset: 'Branding asset reset to default.',
      user_added: 'Tenant member provisioned with isolated scope.',
      rule_added: 'IP security rule added and policy cache invalidated.',
      rule_toggled: 'IP security rule status updated and cache invalidated.',
      rule_removed: 'IP security rule removed.',
      vpn_added: 'Site-to-Site VPN connection configured with Vault-encrypted credentials.',
      vpn_toggled: 'Site-to-Site VPN connection status updated.',
      vpn_removed: 'Site-to-Site VPN connection deleted and secret revoked.',
      action_executed: 'Application operation executed inside isolated tenant boundary.',
    };

    return reply.view('enterprise/tenant-panel.njk', {
      title: `${title} · Application Admin · ${PRODUCT_NAME}`,
      activeNav,
      section,
      session,
      ...enterprise,
      ...extra,
      clientIp,
      ipTestResult: query.ip_result || null,
      tenantUsers: usersRows,
      tenantUsersTotal: usersTotal,
      themes: themesRows,
      ipRules: rulesRows,
      ipRulesTotal: rulesTotal,
      vpnConnections,
      auditLogs: auditsRows,
      auditLogsTotal: auditsTotal,
      pagination: {
        page,
        perPage,
        totalItems,
        totalPages,
        search,
        hasPrev: page > 1,
        hasNext: page < totalPages,
      },
      notice: query.msg || (query.status ? (statusMessages[query.status] || 'Changes saved.') : null),
      error: query.error || null,
    });
  };

  // Redirect base /tenant entry to Users & Roles (Tenant Dashboard removed per tenant-admin cleanup)
  // Only redirect known, read-only bookmarks. Mutations must use the new forms.
  for (const section of ['', '/users', '/branding', '/ip-security', '/audit', '/settings']) {
    app.get('/tenant' + section, (_req, reply) => reply.redirect('/admin' + section));
  }
  app.get('/tenant/app/:pluginId', (req, reply) =>
    reply.redirect('/app/' + encodeURIComponent((req.params as {pluginId: string}).pluginId)));
  app.get('/admin', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const hasTenantAccess =
      session.role === 'super_admin'
        ? await assertTenantAccess(ctx, session.adminId, session.role, tenantId)
        : enterprise.authorizedTenants.some((t) => t.tenant_id === tenantId && t.status === 'active');
    if (!hasTenantAccess) {
      return reply.code(403).view('errors/error.njk', {
        title: 'Access Denied',
        statusCode: 403,
        message: 'You are not authorized to access this tenant workspace.',
      });
    }
    const clientIp = getClientIp(req);
    const ipEval = await ctx.ipPolicy.evaluate(tenantId, 'app_central_cms', clientIp);
    if (!ipEval.allowed && session.role !== 'super_admin') {
      return reply.code(403).view('errors/error.njk', {
        title: 'Access Restricted',
        statusCode: 403,
        message: ipEval.reason || 'Access restricted by IP/VPN policy.',
      });
    }

    const widgets = await resolveEffectiveWidgets(ctx, {
      tenantId,
      adminId: session.adminId,
      role: session.role,
      includeDisabled: false,
    });
    const q = (req.query || {}) as { range?: string };
    const allowedRanges = new Set(['today', '7d', '30d', '90d']);
    const dateRange = allowedRanges.has(String(q.range || '')) ? String(q.range) : '30d';

    return reply.view('enterprise/admin-dashboard.njk', {
      title: `Dashboard · Application Admin · ${PRODUCT_NAME}`,
      activeNav: 'tenant-dashboard',
      session,
      ...enterprise,
      widgets,
      dateRange,
      widgetsJson: JSON.stringify(widgets.map((w) => ({
        widgetId: w.widgetId,
        type: w.type,
        title: w.title,
        size: w.size,
        refreshInterval: w.refreshInterval,
        deepLink: w.deepLink,
        icon: w.icon,
      }))),
    });
  });

  app.get('/admin/dashboard', (_req, reply) => reply.redirect('/admin'));

  app.get('/admin/dashboard/settings', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const hasTenantAccess =
      session.role === 'super_admin'
        ? await assertTenantAccess(ctx, session.adminId, session.role, tenantId)
        : enterprise.authorizedTenants.some((t) => t.tenant_id === tenantId && t.status === 'active');
    if (!hasTenantAccess) {
      return reply.code(403).view('errors/error.njk', {
        title: 'Access Denied',
        statusCode: 403,
        message: 'You are not authorized to access this tenant workspace.',
      });
    }

    const q = (req.query || {}) as { status?: string; error?: string; scope?: string };
    const canManageOrg = session.role === 'super_admin' || session.role === 'tenant_admin';
    const scope = q.scope === 'org' && canManageOrg ? 'org' : 'user';
    const widgets = await resolveEffectiveWidgets(ctx, {
      tenantId,
      adminId: session.adminId,
      role: session.role,
      includeDisabled: true,
    });
    const groupedMap = new Map<string, { ownerPluginId: string; ownerName: string; widgets: typeof widgets }>();
    for (const w of widgets) {
      const existing = groupedMap.get(w.ownerPluginId);
      if (existing) existing.widgets.push(w);
      else groupedMap.set(w.ownerPluginId, { ownerPluginId: w.ownerPluginId, ownerName: w.ownerName, widgets: [w] });
    }

    return reply.view('enterprise/admin-dashboard-settings.njk', {
      title: `Dashboard Settings · Application Admin · ${PRODUCT_NAME}`,
      activeNav: 'tenant-dashboard-settings',
      session,
      ...enterprise,
      scope,
      canManageOrg,
      widgetGroups: Array.from(groupedMap.values()),
      totalWidgets: widgets.length,
      supportedSizes: DASHBOARD_WIDGET_SIZES,
      notice: q.status === 'saved' ? 'Dashboard layout saved.' : q.status === 'reset' ? 'Default dashboard layout restored.' : null,
      error: q.error || null,
    });
  });

  app.post('/admin/dashboard/settings', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const body = (req.body || {}) as Record<string, string | string[]>;
    const canManageOrg = session.role === 'super_admin' || session.role === 'tenant_admin';
    const scope = body.scope === 'org' && canManageOrg ? 'org' : 'user';

    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    const allRegistered = globalDashboardWidgetRegistry.list();

    for (const w of allRegistered) {
      const prefix = `w_${w.widgetId.replace(/[^a-zA-Z0-9_]/g, '_')}`;
      const present = body[`${prefix}_present`] === '1';
      if (!present) continue;
      const enabled = body[`${prefix}_enabled`] === 'on' || body[`${prefix}_enabled`] === '1' || body[`${prefix}_enabled`] === 'true';
      const rawOrder = Number.parseInt(String(body[`${prefix}_order`] ?? w.order), 10);
      const displayOrder = Number.isFinite(rawOrder) ? Math.max(0, Math.min(9999, rawOrder)) : w.order;
      const rawSize = String(body[`${prefix}_size`] || w.defaultSize) as DashboardWidgetSize;
      const size: DashboardWidgetSize = w.supportedSizes.includes(rawSize) ? rawSize : w.defaultSize;
      const rawRefresh = Number.parseInt(String(body[`${prefix}_refresh`] ?? w.refreshInterval), 10);
      const refreshInterval = rawRefresh <= 0 ? 0 : Math.max(30, Math.min(3600, Number.isFinite(rawRefresh) ? rawRefresh : w.refreshInterval));

      if (scope === 'org') {
        const existing = await db.query<{ widget_id: string }>(
          `SELECT widget_id FROM ${db.table('dashboard_org_settings')} WHERE tenant_id = ? AND widget_id = ? LIMIT 1`,
          [tenantId, w.widgetId]
        );
        if (existing.rows.length > 0) {
          await db.query(
            `UPDATE ${db.table('dashboard_org_settings')}
                SET enabled = ?, display_order = ?, size = ?, refresh_interval = ?, updated_by = ?, updated_at = ?
              WHERE tenant_id = ? AND widget_id = ?`,
            [enabled ? 1 : 0, displayOrder, size, refreshInterval, session.email, now, tenantId, w.widgetId]
          );
        } else {
          await db.query(
            `INSERT INTO ${db.table('dashboard_org_settings')}
              (tenant_id, widget_id, enabled, display_order, size, refresh_interval, settings_json, allowed_roles_json, updated_by, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
            [tenantId, w.widgetId, enabled ? 1 : 0, displayOrder, size, refreshInterval, session.email, now]
          );
        }
      } else {
        const existing = await db.query<{ widget_id: string }>(
          `SELECT widget_id FROM ${db.table('dashboard_user_preferences')} WHERE tenant_id = ? AND admin_id = ? AND widget_id = ? LIMIT 1`,
          [tenantId, session.adminId, w.widgetId]
        );
        if (existing.rows.length > 0) {
          await db.query(
            `UPDATE ${db.table('dashboard_user_preferences')}
                SET enabled = ?, display_order = ?, size = ?, refresh_interval = ?, updated_at = ?
              WHERE tenant_id = ? AND admin_id = ? AND widget_id = ?`,
            [enabled ? 1 : 0, displayOrder, size, refreshInterval, now, tenantId, session.adminId, w.widgetId]
          );
        } else {
          await db.query(
            `INSERT INTO ${db.table('dashboard_user_preferences')}
              (tenant_id, admin_id, widget_id, enabled, display_order, size, refresh_interval, settings_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            [tenantId, session.adminId, w.widgetId, enabled ? 1 : 0, displayOrder, size, refreshInterval, now]
          );
        }
      }
    }

    globalDashboardWidgetRegistry.invalidateCache();
    await ctx.audit.log({
      eventType: 'dashboard.settings_updated',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Updated ${scope === 'org' ? 'organization default' : 'personal'} dashboard layout`,
    });

    return reply.redirect(`/admin/dashboard/settings?scope=${scope}&status=saved`);
  });

  app.post('/admin/dashboard/settings/reset', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const body = (req.body || {}) as Record<string, string>;
    const canManageOrg = session.role === 'super_admin' || session.role === 'tenant_admin';
    const scope = body.scope === 'org' && canManageOrg ? 'org' : 'user';
    const db = ctx.dbManager.get();

    if (scope === 'org') {
      await db.query(`DELETE FROM ${db.table('dashboard_org_settings')} WHERE tenant_id = ?`, [tenantId]);
    } else {
      await db.query(`DELETE FROM ${db.table('dashboard_user_preferences')} WHERE tenant_id = ? AND admin_id = ?`, [tenantId, session.adminId]);
    }
    globalDashboardWidgetRegistry.invalidateCache();
    await ctx.audit.log({
      eventType: 'dashboard.settings_reset',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Reset ${scope === 'org' ? 'organization default' : 'personal'} dashboard layout to defaults`,
    });
    return reply.redirect(`/admin/dashboard/settings?scope=${scope}&status=reset`);
  });

  // Batched asynchronous dashboard widget data API (never blocks initial /admin HTML shell)
  app.post('/api/v1/admin/dashboard/widgets/batch', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const hasTenantAccess =
      session.role === 'super_admin'
        ? await assertTenantAccess(ctx, session.adminId, session.role, tenantId)
        : enterprise.authorizedTenants.some((t) => t.tenant_id === tenantId && t.status === 'active');
    if (!hasTenantAccess) {
      return reply.code(403).send({ ok: false, error: 'Forbidden' });
    }

    const body = (req.body || {}) as { widgetIds?: unknown; dateRange?: unknown; compareMode?: unknown; bypassCache?: unknown };
    const reqIds = Array.isArray(body.widgetIds)
      ? body.widgetIds.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 50)
      : [];
    const allowedRanges = new Set(['today', '7d', '30d', '90d', 'ytd']);
    const dateRange = allowedRanges.has(String(body.dateRange || '')) ? String(body.dateRange) : '30d';
    const compareMode = body.compareMode === 'previous' || body.compareMode === 'yoy' ? body.compareMode : 'none';
    const bypassCache = body.bypassCache === true;

    const effective = await resolveEffectiveWidgets(ctx, {
      tenantId,
      adminId: session.adminId,
      role: session.role,
      includeDisabled: false,
    });
    const effectiveMap = new Map(effective.map((w) => [w.widgetId, w]));
    const targetIds = reqIds.length > 0 ? reqIds : effective.map((w) => w.widgetId);
    const abortCtrl = new AbortController();
    req.raw.on('close', () => abortCtrl.abort());

    const results = await Promise.all(
      targetIds.map(async (widgetId) => {
        const eff = effectiveMap.get(widgetId);
        const reg = globalDashboardWidgetRegistry.get(widgetId);
        if (!eff || !reg) {
          return {
            widgetId,
            ok: false,
            durationMs: 0,
            updatedAt: new Date().toISOString(),
            error: 'Widget is unavailable or disabled.',
            errorCode: 'FORBIDDEN',
          };
        }
        const permitted = await canAccessWidget(ctx, session.adminId, session.role, tenantId, reg, eff.allowedRoles);
        if (!permitted) {
          return {
            widgetId,
            ok: false,
            durationMs: 0,
            updatedAt: new Date().toISOString(),
            error: 'Forbidden.',
            errorCode: 'FORBIDDEN',
          };
        }
        return globalDashboardWidgetRegistry.execute(
          widgetId,
          {
            tenantId,
            organizationName: enterprise.activeTenant.name,
            userId: session.adminId,
            userEmail: session.email,
            userRole: session.role,
            permissions: new Set<string>(),
            locale: 'en-IN',
            timezone: 'Asia/Kolkata',
            dateRange,
            compareMode,
            settings: eff.settings,
            signal: abortCtrl.signal,
          },
          { bypassCache }
        );
      })
    );

    return reply.send({ ok: true, tenantId, dateRange, results });
  });

  app.post<{ Params: { widgetId: string } }>('/api/v1/admin/dashboard/widgets/:widgetId/refresh', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const widgetId = String(req.params.widgetId || '').trim();
    const reg = globalDashboardWidgetRegistry.get(widgetId);
    if (!reg) return reply.code(404).send({ ok: false, error: 'Widget not found' });
    const effective = await resolveEffectiveWidgets(ctx, { tenantId, adminId: session.adminId, role: session.role, includeDisabled: false });
    const eff = effective.find((w) => w.widgetId === widgetId);
    if (!eff) return reply.code(403).send({ ok: false, error: 'Forbidden' });
    const abortCtrl = new AbortController();
    req.raw.on('close', () => abortCtrl.abort());
    const result = await globalDashboardWidgetRegistry.execute(
      widgetId,
      {
        tenantId,
        organizationName: enterprise.activeTenant.name,
        userId: session.adminId,
        userEmail: session.email,
        userRole: session.role,
        permissions: new Set<string>(),
        locale: 'en-IN',
        timezone: 'Asia/Kolkata',
        dateRange: '30d',
        settings: eff.settings,
        signal: abortCtrl.signal,
      },
      { bypassCache: true }
    );
    return reply.send({ ok: result.ok, result });
  });

  // Persist drag-and-drop dashboard widget order per user/tenant
  app.post('/api/v1/admin/dashboard/layout', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const body = (req.body || {}) as { items?: Array<{ widgetId?: string; order?: number }> };
    const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();

    for (const it of items) {
      const wid = String(it?.widgetId || '').trim();
      if (!wid) continue;
      const ord = Math.max(0, Math.min(9999, Math.round(Number(it?.order ?? 100))));
      const existing = await db.query<{ widget_id: string }>(
        `SELECT widget_id FROM ${db.table('dashboard_user_preferences')} WHERE tenant_id = ? AND admin_id = ? AND widget_id = ? LIMIT 1`,
        [tenantId, session.adminId, wid]
      );
      if (existing.rows.length > 0) {
        await db.query(
          `UPDATE ${db.table('dashboard_user_preferences')} SET display_order = ?, updated_at = ? WHERE tenant_id = ? AND admin_id = ? AND widget_id = ?`,
          [ord, now, tenantId, session.adminId, wid]
        );
      } else {
        await db.query(
          `INSERT INTO ${db.table('dashboard_user_preferences')} (tenant_id, admin_id, widget_id, enabled, display_order, size, refresh_interval, settings_json, updated_at)
           VALUES (?, ?, ?, NULL, ?, NULL, NULL, NULL, ?)`,
          [tenantId, session.adminId, wid, ord, now]
        );
      }
    }
    return reply.send({ ok: true, saved: items.length });
  });

  // Complete Dashboard Export (CSV / JSON) honoring auth, tenant isolation & permissions
  app.get('/api/v1/admin/dashboard/export', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const hasTenantAccess =
      session.role === 'super_admin'
        ? await assertTenantAccess(ctx, session.adminId, session.role, tenantId)
        : enterprise.authorizedTenants.some((t) => t.tenant_id === tenantId && t.status === 'active');
    if (!hasTenantAccess) return reply.code(403).send({ ok: false, error: 'Forbidden' });

    const q = (req.query || {}) as { format?: string; dateRange?: string };
    const format = q.format === 'json' ? 'json' : 'csv';
    const dateRange = ['today', '7d', '30d', '90d', 'ytd'].includes(String(q.dateRange || '')) ? String(q.dateRange) : '30d';
    const effective = await resolveEffectiveWidgets(ctx, {
      tenantId,
      adminId: session.adminId,
      role: session.role,
      includeDisabled: false,
    });
    const abortCtrl = new AbortController();
    const results = await Promise.all(
      effective.map((eff) =>
        globalDashboardWidgetRegistry.execute(eff.widgetId, {
          tenantId,
          organizationName: enterprise.activeTenant.name,
          userId: session.adminId,
          userEmail: session.email,
          userRole: session.role,
          permissions: new Set<string>(),
          locale: 'en-IN',
          timezone: 'Asia/Kolkata',
          dateRange,
          settings: eff.settings,
          signal: abortCtrl.signal,
        })
      )
    );
    if (format === 'json') {
      return reply
        .header('Content-Disposition', `attachment; filename="dashboard-${tenantId}.json"`)
        .type('application/json')
        .send({ tenantId, dateRange, exportedAt: new Date().toISOString(), widgets: results });
    }
    const escCsv = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = ['"WidgetId","Title","Status","UpdatedAt","Summary"'];
    for (let i = 0; i < effective.length; i++) {
      const w = effective[i]!;
      const r = results[i]!;
      lines.push([w.widgetId, w.title, r.ok ? 'ok' : r.errorCode || 'error', r.updatedAt, JSON.stringify(r.data ?? r.error ?? '')].map(escCsv).join(','));
    }
    return reply
      .header('Content-Disposition', `attachment; filename="dashboard-${tenantId}.csv"`)
      .type('text/csv; charset=utf-8')
      .send(lines.join('\n'));
  });
  app.get('/admin/users', (req, reply) => renderTenantSection(req, reply, 'users', 'tenant-users', 'Users and Roles'));
  app.get('/admin/branding', (req, reply) => renderTenantSection(req, reply, 'branding', 'tenant-branding', 'Theme and Branding'));
  app.get('/admin/ip-security', (req, reply) => renderTenantSection(req, reply, 'ip', 'tenant-ip', 'IP & VPN Security'));
  app.get('/admin/audit', (req, reply) => renderTenantSection(req, reply, 'audit', 'tenant-audit', 'Audit History'));
  app.get('/admin/settings', (req, reply) => renderTenantSection(req, reply, 'settings', 'tenant-settings', 'Application Settings'));

  // Dynamic Installed Application Menu Workspaces (per active verified application/plugin)
  app.get('/app', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const session = req.cmsSession!;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, enterprise.activeTenant.tenant_id))) return reply.code(403).send();
    return reply.view('enterprise/workspace.njk', { ...enterprise, session, title: enterprise.activeTenant.name });
  });

  app.get('/app/:pluginId', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const { pluginId } = req.params as { pluginId: string };
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    const db = ctx.dbManager.get();

    const plugRes = await db.query<{
      plugin_id: string;
      name: string;
      version: string;
      description: string | null;
      status: string;
      compliance_status: string;
      services_used_json: string | null;
      permissions_json: string | null;
    }>(
      `SELECT plugin_id, name, version, description, status, compliance_status, services_used_json, permissions_json
         FROM ${db.table('plugins')}
        WHERE plugin_id = ? AND status = 'active' AND compliance_status = 'verified'
        LIMIT 1`,
      [pluginId]
    );
    const appPlugin = plugRes.rows[0];
    if (!appPlugin) {
      return reply.code(404).view('errors/error.njk', {
        title: 'Application Not Found',
        statusCode: 404,
        message: 'This application menu is either not installed or currently inactive.',
      });
    }

    const [opsRes, entriesRes] = await Promise.all([
      db.query(
        `SELECT operation_id, method, path, permission_code, enabled, description
           FROM ${db.table('api_operations')}
          WHERE plugin_id = ?
          ORDER BY id ASC`,
        [pluginId]
      ),
      db.query(
        `SELECT entry_id, resource_type, title, body_text, visibility, updated_at
           FROM ${db.table('search_index_entries')}
          WHERE tenant_id = ?
          ORDER BY id DESC
          LIMIT 25`,
        [tenantId]
      ),
    ]);

    return renderTenantSection(req, reply, 'app', `tenant-app-${pluginId}`, appPlugin.name, {
      currentAppPlugin: appPlugin,
      appOperations: opsRes.rows,
      appRecords: entriesRes.rows,
    });
  });

  app.post('/app/:pluginId/action', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const { pluginId } = req.params as { pluginId: string };
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }

    const body = (req.body || {}) as Record<string, string>;
    const operationSegment = String(body.operation || 'list').trim();
    const title = String(body.title || '').trim();
    const bodyText = String(body.body_text || '').trim();
    const method = body.method === 'POST' ? 'POST' : 'GET';

    const outcome = await executeGovernedPluginOperation(ctx, {
      pluginId,
      operationSegment,
      method,
      caller: {
        tenantId,
        authType: 'session',
        actor: session.email,
        adminId: session.adminId,
        role: session.role,
      },
      payload: title || bodyText ? { title, bodyText } : {},
    });

    if (!outcome.ok) {
      return reply.redirect(`/app/${encodeURIComponent(pluginId)}?error=` + encodeURIComponent(outcome.error));
    }

    if (method === 'POST' && title) {
      const db = ctx.dbManager.get();
      await db.query(
        `INSERT INTO ${db.table('search_index_entries')} (entry_id, tenant_id, app_id, resource_type, resource_id, title, body_text, visibility, updated_at)
         VALUES (?, ?, 'app_central_cms', ?, ?, ?, ?, 'private', ?)`,
        [
          `srch_${crypto.randomBytes(6).toString('hex')}`,
          tenantId,
          pluginId.slice(0, 32),
          `rec_${crypto.randomBytes(4).toString('hex')}`,
          title.slice(0, 160),
          bodyText.slice(0, 1000) || `Created inside ${pluginId}`,
          new Date().toISOString(),
        ]
      );
    }

    return reply.redirect(`/app/${encodeURIComponent(pluginId)}?status=action_executed`);
  });

  // Provision a tenant-scoped member (never grants super_admin)
  app.post('/admin/users/create', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:users:manage', tenantId))) {
      return;
    }

    const body = (req.body || {}) as Record<string, string>;
    const fullName = String(body.full_name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const requestedRole = String(body.role_slug || 'viewer').trim();
    if (requestedRole === 'super_admin') {
      return reply.redirect('/admin/users?error=' + encodeURIComponent('Tenant administrators cannot assign the Super Administrator role.'));
    }
    const dbCheck = ctx.dbManager.get();
    const roleCheck = await dbCheck.query<{ slug: string; scope: string }>(
      `SELECT slug, scope FROM ${dbCheck.table('roles')} WHERE slug = ? AND scope = 'tenant' LIMIT 1`,
      [requestedRole]
    );
    if (!roleCheck.rows[0]) {
      return reply.redirect('/admin/users?error=' + encodeURIComponent('Select a valid tenant-scoped role.'));
    }
    const safeRole = roleCheck.rows[0].slug;

    if (fullName.length < 2 || !email.includes('@')) {
      return reply.redirect('/admin/users?error=' + encodeURIComponent('Provide a valid full name and email address.'));
    }
    const pwdCheck = validatePasswordStrength(password);
    if (!pwdCheck.valid) {
      return reply.redirect('/admin/users?error=' + encodeURIComponent(pwdCheck.message || 'Weak password.'));
    }

    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    const existing = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`,
      [email]
    );
    let adminId: number;
    if (existing.rows[0]) {
      adminId = existing.rows[0].id;
    } else {
      const hash = await hashPassword(password);
      await db.query(
        `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
        [fullName, email, hash, safeRole, now, now]
      );
      const created = await db.query<{ id: number }>(
        `SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`,
        [email]
      );
      adminId = created.rows[0]!.id;
    }

    const memExists = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('tenant_memberships')} WHERE tenant_id = ? AND admin_id = ? LIMIT 1`,
      [tenantId, adminId]
    );
    if (memExists.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
         VALUES (?, ?, ?, 'active', ?)`,
        [tenantId, adminId, safeRole, now]
      );
    }

    await ctx.audit.log({
      eventType: 'tenant.user_added',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Assigned ${email} (${safeRole}) to tenant ${enterprise.activeTenant.name}`,
    });
    return reply.redirect('/admin/users?status=user_added');
  });

  // Tenant-scoped Static IP / CIDR Security rules
  app.post('/admin/ip-security/rules', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const body = (req.body || {}) as Record<string, string>;
    const rawValue = body.rule_type === 'static_ip'
      ? (body.static_ip || body.cidr_rule || '')
      : body.rule_type === 'cidr'
        ? (body.cidr_range || body.cidr_rule || '')
        : (body.cidr_rule || body.static_ip || body.cidr_range || '');

    const parsed = parseIpRuleInput(body.rule_type, rawValue);
    if (!parsed.valid) {
      return reply.redirect('/admin/ip-security?error=' + encodeURIComponent(parsed.error));
    }

    const action = body.action === 'deny' ? 'deny' : 'allow';
    const scope = body.scope === 'application' ? 'application' : 'tenant';

    const db = ctx.dbManager.get();
    await db.query(
      `INSERT INTO ${db.table('ip_policies')} (policy_id, tenant_id, app_id, scope, rule_type, action, cidr_rule, label, enabled, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        `ip_${crypto.randomBytes(6).toString('hex')}`,
        tenantId,
        scope === 'application' ? 'app_central_cms' : null,
        scope,
        parsed.ruleType,
        action,
        parsed.normalized,
        String(body.label || '').slice(0, 120) || null,
        session.email,
        new Date().toISOString(),
      ]
    );
    ctx.ipPolicy.invalidateTenant(tenantId);
    await ctx.audit.log({
      eventType: 'ip_policy.added',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Added tenant ${scope} ${parsed.ruleType} ${action} rule ${parsed.normalized}`,
    });
    return reply.redirect('/admin/ip-security?status=rule_added');
  });

  app.post('/admin/ip-security/rules/:policyId/toggle', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const { policyId } = req.params as { policyId: string };
    const db = ctx.dbManager.get();
    const cur = await db.query<{ enabled: number }>(
      `SELECT enabled FROM ${db.table('ip_policies')} WHERE policy_id = ? AND tenant_id = ? LIMIT 1`,
      [policyId, tenantId]
    );
    if (cur.rows[0]) {
      const next = cur.rows[0].enabled ? 0 : 1;
      await db.query(
        `UPDATE ${db.table('ip_policies')} SET enabled = ? WHERE policy_id = ? AND tenant_id = ?`,
        [next, policyId, tenantId]
      );
      ctx.ipPolicy.invalidateTenant(tenantId);
      await ctx.audit.log({
        eventType: 'ip_policy.toggled',
        tenantId,
        actorEmail: session.email,
        ipAddress: getClientIp(req),
        summary: `${next ? 'Enabled' : 'Disabled'} tenant IP rule ${policyId}`,
      });
    }
    return reply.redirect('/admin/ip-security?status=rule_toggled');
  });

  app.post('/admin/ip-security/rules/:policyId/delete', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const { policyId } = req.params as { policyId: string };
    const db = ctx.dbManager.get();
    await db.query(
      `DELETE FROM ${db.table('ip_policies')} WHERE policy_id = ? AND tenant_id = ?`,
      [policyId, tenantId]
    );
    ctx.ipPolicy.invalidateTenant(tenantId);
    await ctx.audit.log({
      eventType: 'ip_policy.removed',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Removed IP rule ${policyId}`,
    });
    return reply.redirect('/admin/ip-security?status=rule_removed');
  });

  // Tenant-scoped Site-to-Site VPN Connections & Security
  app.post('/admin/ip-security/vpn', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const body = (req.body || {}) as Record<string, string>;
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
      return reply.redirect('/admin/ip-security?error=' + encodeURIComponent(created.error));
    }

    await ctx.audit.log({
      eventType: 'vpn.created',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Configured Site-to-Site VPN tunnel "${created.name}" (${created.vpnId})`,
    });
    return reply.redirect('/admin/ip-security?status=vpn_added');
  });

  app.post('/admin/ip-security/vpn/:vpnId/verify', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const { vpnId } = req.params as { vpnId: string };
    const result = await verifyTenantVpnConnection(ctx, vpnId, tenantId);
    await ctx.audit.log({
      eventType: 'vpn.verified',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `${result.ok ? 'Verified' : 'VPN verification issue'} (${vpnId}): ${result.summary}`,
    });
    return reply.redirect(
      `/admin/ip-security?${result.ok ? 'msg' : 'error'}=` + encodeURIComponent(result.summary)
    );
  });

  app.post('/admin/ip-security/vpn/:vpnId/toggle', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const { vpnId } = req.params as { vpnId: string };
    const next = await toggleTenantVpnConnection(ctx, vpnId, tenantId);
    if (next) {
      await ctx.audit.log({
        eventType: 'vpn.toggled',
        tenantId,
        actorEmail: session.email,
        ipAddress: getClientIp(req),
        summary: `Changed Site-to-Site VPN ${vpnId} status to ${next}`,
      });
    }
    return reply.redirect('/admin/ip-security?status=vpn_toggled');
  });

  app.post('/admin/ip-security/vpn/:vpnId/delete', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const { vpnId } = req.params as { vpnId: string };
    await deleteTenantVpnConnection(ctx, vpnId, tenantId);
    await ctx.audit.log({
      eventType: 'vpn.deleted',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Deleted Site-to-Site VPN connection ${vpnId}`,
    });
    return reply.redirect('/admin/ip-security?status=vpn_removed');
  });

  app.post('/admin/ip-security/test', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }

    const body = (req.body || {}) as Record<string, string>;
    const testIp = String(body.test_ip || getClientIp(req)).trim();
    const parsedIp = parseIpRuleInput('static_ip', testIp);
    if (!parsedIp.valid) {
      return reply.redirect(
        '/admin/ip-security?error=' +
          encodeURIComponent(`Invalid IP address "${testIp}": ${parsedIp.error}`) +
          '&test_ip=' +
          encodeURIComponent(testIp)
      );
    }
    const evalRes = await ctx.ipPolicy.evaluate(tenantId, 'app_central_cms', parsedIp.normalized);
    const summary = `${evalRes.allowed ? 'ALLOWED' : 'DENIED'} — ${evalRes.reason}`;
    return reply.redirect(
      '/admin/ip-security?ip_result=' +
        encodeURIComponent(summary) +
        '&test_ip=' +
        encodeURIComponent(testIp)
    );
  });
}
