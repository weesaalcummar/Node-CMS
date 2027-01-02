import type { AppContext } from '../core/app-context.js';
import {
  globalDashboardWidgetRegistry,
  DASHBOARD_WIDGET_SIZES,
  type DashboardWidgetSize,
  type RegisteredDashboardWidget,
} from './dashboard-widget-registry.js';
import { getLoadedCompiledPlugins } from './plugin-runtime.js';
import { hasPermission } from './rbac-service.js';
import { hasPluginPermission } from './plugin-permissions.js';

export interface OrgWidgetSettingRow {
  tenant_id: string;
  widget_id: string;
  enabled: number;
  display_order: number;
  size: string;
  refresh_interval: number;
  settings_json: string | null;
  allowed_roles_json: string | null;
  updated_by: string;
  updated_at: string;
}

export interface UserWidgetPrefRow {
  tenant_id: string;
  admin_id: number;
  widget_id: string;
  enabled: number | null;
  display_order: number | null;
  size: string | null;
  refresh_interval: number | null;
  settings_json: string | null;
  updated_at: string;
}

export interface EffectiveDashboardWidget {
  widgetId: string;
  ownerPluginId: string;
  ownerName: string;
  title: string;
  description: string;
  category: string;
  type: RegisteredDashboardWidget['type'];
  icon: string;
  enabled: boolean;
  orgEnabled: boolean;
  order: number;
  size: DashboardWidgetSize;
  supportedSizes: DashboardWidgetSize[];
  refreshInterval: number;
  cacheTTL: number;
  settings: Record<string, unknown>;
  settingsSchema: RegisteredDashboardWidget['settingsSchema'];
  deepLink: string | null;
  permission: string | null;
  allowedRoles: string[];
}

export function registerNativeCmsDashboardWidgets(ctx: AppContext): void {
  globalDashboardWidgetRegistry.unregisterByOwner('cms');

  globalDashboardWidgetRegistry.register({
    ownerPluginId: 'cms',
    ownerName: 'BasketHunt CMS',
    widget: {
      id: 'org-members',
      title: 'Organization Members',
      description: 'Total active members assigned to this organization.',
      category: 'Organization',
      type: 'metric',
      icon: 'users',
      defaultEnabled: true,
      defaultSize: 'small',
      order: 10,
      refreshInterval: 300,
      cacheTTL: 60,
      deepLink: '/admin/users',
      provider: async (pctx) => {
        const db = ctx.dbManager.get();
        const res = await db.query<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM ${db.table('tenant_memberships')} WHERE tenant_id = ?`,
          [pctx.tenantId]
        );
        return {
          value: Number(res.rows[0]?.cnt || 0),
          label: 'Active Members',
          sublabel: pctx.organizationName,
        };
      },
    },
  });

  globalDashboardWidgetRegistry.register({
    ownerPluginId: 'cms',
    ownerName: 'BasketHunt CMS',
    widget: {
      id: 'active-plugins',
      title: 'Active Applications',
      description: 'Installed and enabled plugins running inside this CMS.',
      category: 'Applications',
      type: 'metric',
      icon: 'puzzle',
      defaultEnabled: true,
      defaultSize: 'small',
      order: 20,
      refreshInterval: 300,
      cacheTTL: 60,
      provider: async () => {
        const loaded = getLoadedCompiledPlugins().filter((p) => p.status === 'active');
        return {
          value: loaded.length,
          label: 'Active Plugins',
          sublabel: loaded.length === 1 ? '1 active extension' : `${loaded.length} active extensions`,
        };
      },
    },
  });

  globalDashboardWidgetRegistry.register({
    ownerPluginId: 'cms',
    ownerName: 'BasketHunt CMS',
    widget: {
      id: 'role-distribution',
      title: 'Team Roles Distribution',
      description: 'Active organization members grouped by assigned role.',
      category: 'Organization',
      type: 'donut_chart',
      icon: 'users',
      defaultEnabled: true,
      defaultSize: 'medium',
      order: 30,
      refreshInterval: 300,
      cacheTTL: 60,
      deepLink: '/admin/users',
      provider: async (pctx) => {
        const db = ctx.dbManager.get();
        const res = await db.query<{ role_slug: string; cnt: number }>(
          `SELECT role_slug, COUNT(*) AS cnt
             FROM ${db.table('tenant_memberships')}
            WHERE tenant_id = ?
            GROUP BY role_slug
            ORDER BY cnt DESC`,
          [pctx.tenantId]
        );
        return {
          labels: res.rows.map((r) => String(r.role_slug || 'member')),
          values: res.rows.map((r) => Number(r.cnt || 0)),
          unit: 'users',
        };
      },
    },
  });

  globalDashboardWidgetRegistry.register({
    ownerPluginId: 'cms',
    ownerName: 'BasketHunt CMS',
    widget: {
      id: 'installed-apps-summary',
      title: 'Installed Applications Overview',
      description: 'Enabled extensions contributing features to this workspace.',
      category: 'Applications',
      type: 'table',
      icon: 'puzzle',
      defaultEnabled: true,
      defaultSize: 'medium',
      order: 35,
      refreshInterval: 300,
      cacheTTL: 60,
      provider: async () => {
        const loaded = getLoadedCompiledPlugins().filter((p) => p.status === 'active');
        return {
          columns: ['Application', 'Version', 'Status'],
          rows: loaded.map((p) => [p.name || p.pluginId, `v${p.version}`, 'Active']),
          emptyText: 'No active applications installed yet.',
        };
      },
    },
  });

  globalDashboardWidgetRegistry.register({
    ownerPluginId: 'cms',
    ownerName: 'BasketHunt CMS',
    widget: {
      id: 'quick-actions',
      title: 'Quick Actions',
      description: 'Common administrative shortcuts for this organization.',
      category: 'Organization',
      type: 'quick_actions',
      icon: 'zap',
      defaultEnabled: true,
      defaultSize: 'full',
      order: 40,
      refreshInterval: 0,
      cacheTTL: 300,
      provider: async () => ({
        actions: [
          { label: 'Users & Roles', href: '/admin/users', icon: 'users' },
          { label: 'Theme & Branding', href: '/admin/branding', icon: 'palette' },
          { label: 'IP & VPN Security', href: '/admin/ip-security', icon: 'shield-check' },
          { label: 'Application Settings', href: '/admin/settings', icon: 'settings' },
          { label: 'Dashboard Settings', href: '/admin/dashboard/settings', icon: 'sliders' },
        ],
      }),
    },
  });
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function canAccessWidget(
  ctx: AppContext,
  adminId: number,
  role: string,
  tenantId: string,
  widget: RegisteredDashboardWidget,
  allowedRoles: string[]
): Promise<boolean> {
  if (role === 'super_admin') return true;
  if (allowedRoles.length > 0 && !allowedRoles.includes(role)) return false;
  if (!widget.permission) return true;
  if (widget.ownerPluginId === 'cms') {
    return hasPermission(ctx, adminId, role, widget.permission, tenantId);
  }
  return hasPluginPermission(ctx.dbManager.get(), {
    role,
    tenantId,
    pluginId: widget.ownerPluginId,
    permissionCode: widget.permission,
  });
}

export async function resolveEffectiveWidgets(
  ctx: AppContext,
  params: {
    tenantId: string;
    adminId: number;
    role: string;
    includeDisabled?: boolean;
  }
): Promise<EffectiveDashboardWidget[]> {
  const db = ctx.dbManager.get();
  const registered = globalDashboardWidgetRegistry.list();
  if (registered.length === 0) return [];

  let orgRows: OrgWidgetSettingRow[] = [];
  let userRows: UserWidgetPrefRow[] = [];
  if (await db.tableExists('dashboard_org_settings')) {
    orgRows = (
      await db.query<OrgWidgetSettingRow>(
        `SELECT * FROM ${db.table('dashboard_org_settings')} WHERE tenant_id = ?`,
        [params.tenantId]
      )
    ).rows;
  }
  if (await db.tableExists('dashboard_user_preferences')) {
    userRows = (
      await db.query<UserWidgetPrefRow>(
        `SELECT * FROM ${db.table('dashboard_user_preferences')} WHERE tenant_id = ? AND admin_id = ?`,
        [params.tenantId, params.adminId]
      )
    ).rows;
  }

  const orgMap = new Map(orgRows.map((r) => [r.widget_id, r]));
  const userMap = new Map(userRows.map((r) => [r.widget_id, r]));
  const out: EffectiveDashboardWidget[] = [];

  for (const w of registered) {
    const org = orgMap.get(w.widgetId);
    const usr = userMap.get(w.widgetId);
    const allowedRoles = safeJsonParse<string[]>(org?.allowed_roles_json, []);
    const permitted = await canAccessWidget(ctx, params.adminId, params.role, params.tenantId, w, allowedRoles);
    if (!permitted) continue;

    const orgEnabled = org ? Boolean(org.enabled) : w.defaultEnabled;
    // User preference can hide a widget enabled by org, never force-enable one disabled by org!
    const enabled = orgEnabled ? (usr && usr.enabled !== null ? Boolean(usr.enabled) : true) : false;
    if (!params.includeDisabled && !enabled) continue;

    const rawSize = (usr?.size || org?.size || w.defaultSize) as DashboardWidgetSize;
    const size: DashboardWidgetSize = w.supportedSizes.includes(rawSize)
      ? rawSize
      : DASHBOARD_WIDGET_SIZES.includes(rawSize) && w.supportedSizes.includes(w.defaultSize)
        ? w.defaultSize
        : w.supportedSizes[0]!;

    const order =
      usr && usr.display_order !== null
        ? Number(usr.display_order)
        : org
          ? Number(org.display_order)
          : w.order;

    const refreshInterval =
      usr && usr.refresh_interval !== null
        ? Number(usr.refresh_interval)
        : org
          ? Number(org.refresh_interval)
          : w.refreshInterval;

    const settings = {
      ...safeJsonParse<Record<string, unknown>>(org?.settings_json, {}),
      ...safeJsonParse<Record<string, unknown>>(usr?.settings_json, {}),
    };

    out.push({
      widgetId: w.widgetId,
      ownerPluginId: w.ownerPluginId,
      ownerName: w.ownerName,
      title: w.title,
      description: w.description,
      category: w.category,
      type: w.type,
      icon: w.icon,
      enabled,
      orgEnabled,
      order,
      size,
      supportedSizes: w.supportedSizes,
      refreshInterval: refreshInterval <= 0 ? 0 : Math.max(30, Math.min(3600, refreshInterval)),
      cacheTTL: w.cacheTTL,
      settings,
      settingsSchema: w.settingsSchema,
      deepLink: w.deepLink,
      permission: w.permission,
      allowedRoles,
    });
  }

  return out.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
}
