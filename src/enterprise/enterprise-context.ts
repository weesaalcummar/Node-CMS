import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { CMS_VERSION, PRODUCT_NAME } from '../core/constants.js';
import { resolveCookieOptions } from '../middleware/security.js';
import { DEFAULT_APP_ID, PRIMARY_TENANT_ID } from './bootstrap.js';

export const ACTIVE_TENANT_COOKIE = 'bh_cms_tenant';
export const ACTIVE_PANEL_COOKIE = 'bh_cms_panel';

export type PanelMode = 'super_admin' | 'tenant_admin';
export type OperatingMode = 'single_tenant' | 'multi_tenant';

export interface TenantSummary {
  tenant_id: string;
  name: string;
  slug: string;
  status: string;
  is_primary: number;
  central_ref: string | null;
  contact_email: string | null;
  created_at: string;
}

export interface AppLauncherItem {
  app_id: string;
  slug: string;
  name: string;
  description: string | null;
  launch_url: string;
  theme_slug: string;
  status: string;
}

export interface EnterpriseBrandingState {
  theme_slug: string;
  primary_color: string;
  accent_color: string;
  logo_file_id: string | null;
  header_logo_ref: string | null;
  collapse_logo_ref: string | null;
  favicon_ref: string | null;
  headerLogoUrl: string;
  collapseLogoUrl: string;
  faviconUrl: string;
  hasCustomHeaderLogo: boolean;
  hasCustomCollapseLogo: boolean;
  hasCustomFavicon: boolean;
}

export interface EnterpriseLayoutData {
  operatingMode: OperatingMode;
  panelMode: PanelMode;
  activeTenant: TenantSummary;
  authorizedTenants: TenantSummary[];
  authorizedApps: AppLauncherItem[];
  activeApp: AppLauncherItem;
  activeBranding: EnterpriseBrandingState;
  adminInitials: string;
  siteName: string;
  cmsVersion: string;
  productName: string;
  csrfToken: string;
  timezone: string;
  isSuperAdmin: boolean;
}

export function computeInitials(name: string): string {
  const parts = String(name || 'SA').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'SA';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] || ''}${parts[parts.length - 1]![0] || ''}`.toUpperCase();
}

export async function getSettingValue(ctx: AppContext, key: string, fallback: string): Promise<string> {
  if (!ctx.dbManager.isConnected()) return fallback;
  const db = ctx.dbManager.get();
  const res = await db.query<{ setting_value: string }>(
    `SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`,
    [key]
  );
  return res.rows[0]?.setting_value ?? fallback;
}

export async function setSettingValue(ctx: AppContext, key: string, value: string, group: string): Promise<void> {
  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  const exists = await db.query<{ setting_key: string }>(
    `SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`,
    [key]
  );
  if (exists.rows[0]) {
    await db.query(
      `UPDATE ${db.table('settings')} SET setting_value = ?, setting_group = ?, updated_at = ? WHERE setting_key = ?`,
      [value, group, now, key]
    );
  } else {
    await db.query(
      `INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`,
      [key, value, group, now]
    );
  }
}

export async function getOperatingMode(ctx: AppContext): Promise<OperatingMode> {
  const val = await getSettingValue(ctx, 'operating_mode', 'single_tenant');
  return val === 'multi_tenant' ? 'multi_tenant' : 'single_tenant';
}

export async function getAuthorizedTenants(ctx: AppContext, adminId: number, role: string): Promise<TenantSummary[]> {
  const db = ctx.dbManager.get();
  if (role === 'super_admin') {
    const res = await db.query<TenantSummary>(
      `SELECT tenant_id, name, slug, status, is_primary, central_ref, contact_email, created_at
         FROM ${db.table('tenants')}
        WHERE status <> 'retired'
        ORDER BY is_primary DESC, name ASC`
    );
    return res.rows;
  }
  const res = await db.query<TenantSummary>(
    `SELECT t.tenant_id, t.name, t.slug, t.status, t.is_primary, t.central_ref, t.contact_email, t.created_at
       FROM ${db.table('tenants')} t
       JOIN ${db.table('tenant_memberships')} tm ON tm.tenant_id = t.tenant_id
      WHERE tm.admin_id = ? AND tm.status = 'active' AND t.status = 'active'
      ORDER BY t.is_primary DESC, t.name ASC`,
    [adminId]
  );
  return res.rows;
}

export async function resolveActiveTenant(req: FastifyRequest, ctx: AppContext): Promise<{
  activeTenant: TenantSummary;
  authorizedTenants: TenantSummary[];
}> {
  const session = req.cmsSession!;
  const authorizedTenants = await getAuthorizedTenants(ctx, session.adminId, session.role);
  const requestedId = String(req.cookies?.[ACTIVE_TENANT_COOKIE] || '').trim();
  const matched = authorizedTenants.find((t) => t.tenant_id === requestedId);
  if (matched) {
    return { activeTenant: matched, authorizedTenants };
  }
  const fallback = authorizedTenants[0] || {
    tenant_id: PRIMARY_TENANT_ID,
    name: ctx.configStore.get()?.siteName || 'BasketHunt Cloud Services',
    slug: 'baskethunt-cloud-services',
    status: 'active',
    is_primary: 1,
    central_ref: null,
    contact_email: session.email,
    created_at: new Date().toISOString(),
  };
  return { activeTenant: fallback, authorizedTenants };
}

export function resolvePanelMode(req: FastifyRequest): PanelMode {
  const raw = String(req.cookies?.[ACTIVE_PANEL_COOKIE] || '').trim();
  if (raw === 'tenant_admin' || req.url.startsWith('/tenant')) return 'tenant_admin';
  return 'super_admin';
}

export function setTenantCookie(req: FastifyRequest, reply: FastifyReply, tenantId: string): void {
  reply.setCookie(ACTIVE_TENANT_COOKIE, tenantId, resolveCookieOptions(req, 60 * 60 * 24 * 30, true));
}

export function setPanelCookie(req: FastifyRequest, reply: FastifyReply, mode: PanelMode): void {
  reply.setCookie(ACTIVE_PANEL_COOKIE, mode, resolveCookieOptions(req, 60 * 60 * 24 * 30, true));
}

export async function buildEnterpriseViewData(
  req: FastifyRequest,
  ctx: AppContext,
  overridePanel?: PanelMode
): Promise<EnterpriseLayoutData> {
  const session = req.cmsSession!;
  const cfg = ctx.configStore.get()!;
  const db = ctx.dbManager.get();

  const [operatingMode, tenantInfo] = await Promise.all([
    getOperatingMode(ctx),
    resolveActiveTenant(req, ctx),
  ]);

  const activeTenantId = tenantInfo.activeTenant.tenant_id;

  // Each CMS installation independently powers a single application
  const appsRes = await db.query<AppLauncherItem>(
    `SELECT app_id, slug, name, description, launch_url, theme_slug, status
       FROM ${db.table('applications')}
      WHERE app_id = ?
      LIMIT 1`,
    [DEFAULT_APP_ID]
  );
  const singleApp: AppLauncherItem = appsRes.rows[0] || {
    app_id: DEFAULT_APP_ID,
    slug: 'central-cms',
    name: cfg.siteName || 'BasketHunt Application',
    description: 'Standalone single-application CMS installation.',
    launch_url: '/tenant',
    theme_slug: 'baskethunt-enterprise',
    status: 'active',
  };

  let brandingRow: {
    theme_slug: string;
    primary_color: string;
    accent_color: string;
    logo_file_id: string | null;
    header_logo_ref?: string | null;
    collapse_logo_ref?: string | null;
    favicon_ref?: string | null;
    updated_at?: string;
  } | undefined;

  try {
    const brandingRes = await db.query<{
      theme_slug: string;
      primary_color: string;
      accent_color: string;
      logo_file_id: string | null;
      header_logo_ref: string | null;
      collapse_logo_ref: string | null;
      favicon_ref: string | null;
      updated_at: string;
    }>(
      `SELECT theme_slug, primary_color, accent_color, logo_file_id, header_logo_ref, collapse_logo_ref, favicon_ref, updated_at
         FROM ${db.table('tenant_branding')}
        WHERE tenant_id = ?
        ORDER BY updated_at DESC
        LIMIT 1`,
      [activeTenantId]
    );
    brandingRow = brandingRes.rows[0];
  } catch {
    const fallbackRes = await db.query<{
      theme_slug: string;
      primary_color: string;
      accent_color: string;
      logo_file_id: string | null;
      updated_at: string;
    }>(
      `SELECT theme_slug, primary_color, accent_color, logo_file_id, updated_at
         FROM ${db.table('tenant_branding')}
        WHERE tenant_id = ?
        ORDER BY updated_at DESC
        LIMIT 1`,
      [activeTenantId]
    );
    brandingRow = fallbackRes.rows[0];
  }

  const versionTag = encodeURIComponent(brandingRow?.updated_at || '1');
  const encodedTenant = encodeURIComponent(activeTenantId);
  const headerRef = brandingRow?.header_logo_ref || null;
  const collapseRef = brandingRow?.collapse_logo_ref || null;
  const faviconRef = brandingRow?.favicon_ref || null;

  const activeBranding: EnterpriseBrandingState = {
    theme_slug: brandingRow?.theme_slug || 'baskethunt-enterprise',
    primary_color: brandingRow?.primary_color || '#FF6B00',
    accent_color: brandingRow?.accent_color || '#111318',
    logo_file_id: brandingRow?.logo_file_id || null,
    header_logo_ref: headerRef,
    collapse_logo_ref: collapseRef,
    favicon_ref: faviconRef,
    headerLogoUrl: headerRef
      ? `/branding/assets/${encodedTenant}/header_logo?v=${versionTag}`
      : '/assets/images/baskethunt-wordmark.svg',
    collapseLogoUrl: collapseRef
      ? `/branding/assets/${encodedTenant}/collapse_logo?v=${versionTag}`
      : '/assets/images/logo-mark.svg',
    faviconUrl: faviconRef
      ? `/branding/assets/${encodedTenant}/favicon?v=${versionTag}`
      : '/assets/images/logo-mark.svg',
    hasCustomHeaderLogo: Boolean(headerRef),
    hasCustomCollapseLogo: Boolean(collapseRef),
    hasCustomFavicon: Boolean(faviconRef),
  };

  return {
    operatingMode,
    panelMode: overridePanel || resolvePanelMode(req),
    activeTenant: tenantInfo.activeTenant,
    authorizedTenants: tenantInfo.authorizedTenants,
    authorizedApps: [singleApp],
    activeApp: singleApp,
    activeBranding,
    adminInitials: computeInitials(session.fullName),
    siteName: cfg.siteName,
    cmsVersion: cfg.version || CMS_VERSION,
    productName: PRODUCT_NAME,
    csrfToken: session.csrfToken,
    timezone: cfg.timezone,
    isSuperAdmin: session.role === 'super_admin',
  };
}

/**
 * Verifies server-side Super Admin privilege.
 * Hiding navigation links never substitutes for server-side enforcement (PDF Sec 1.1).
 */
export function requireSuperAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
  const session = req.cmsSession;
  if (!session || session.role !== 'super_admin') {
    const acceptsJson = String(req.headers.accept || '').includes('application/json');
    if (acceptsJson) {
      void reply.code(403).send({ error: 'Forbidden: Super Administrator privileges required.' });
      return false;
    }
    void reply.code(403).view('errors/error.njk', {
      title: 'Access Denied · BasketHunt Enterprise CMS',
      statusCode: 403,
      message: 'This operation requires BasketHunt Super Administrator privileges.',
    });
    return false;
  }
  return true;
}

/**
 * Validates that a caller belongs to targetTenantId before reading or mutating tenant-scoped data.
 * Non-super-admin callers must have an active membership on an active tenant.
 */
export async function assertTenantAccess(
  ctx: AppContext,
  adminId: number,
  role: string,
  targetTenantId: string
): Promise<boolean> {
  if (!targetTenantId) return false;
  const db = ctx.dbManager.get();
  if (role === 'super_admin') {
    const tExists = await db.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM ${db.table('tenants')} WHERE tenant_id = ? AND status <> 'retired' LIMIT 1`,
      [targetTenantId]
    );
    return tExists.rows.length > 0;
  }
  const res = await db.query<{ id: number }>(
    `SELECT tm.id
       FROM ${db.table('tenant_memberships')} tm
       JOIN ${db.table('tenants')} t ON t.tenant_id = tm.tenant_id
      WHERE tm.tenant_id = ? AND tm.admin_id = ? AND tm.status = 'active' AND t.status = 'active'
      LIMIT 1`,
    [targetTenantId, adminId]
  );
  return res.rows.length > 0;
}
