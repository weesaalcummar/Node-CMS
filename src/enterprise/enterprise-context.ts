import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { CMS_VERSION, PRODUCT_NAME } from '../core/constants.js';
import { cmsAssetUrl } from '../core/release-assets.js';
import { BoundedTtlMap } from '../core/bounded-cache.js';
import { resolveCookieOptions } from '../middleware/security.js';
import { DEFAULT_APP_ID, getPrimaryTenantId, PRIMARY_TENANT_ID } from './bootstrap.js';
import {
  getLoadedCompiledPluginMenuGroups,
  getLoadedCompiledPluginMenus,
  type PluginRegisteredMenu,
  type PluginRegisteredMenuGroup,
} from './plugin-runtime.js';
import { hasPluginPermission } from './plugin-permissions.js';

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

export interface DirectoryAppItem {
  slug: string;
  name: string;
  launchUrl: string;
  description?: string;
  role?: string;
}

export interface TenantAppMenuItem {
  pluginId: string;
  name: string;
  version: string;
  description: string | null;
}

export interface EnterpriseLayoutData {
  operatingMode: OperatingMode;
  panelMode: PanelMode;
  activeTenant: TenantSummary;
  authorizedTenants: TenantSummary[];
  authorizedApps: AppLauncherItem[];
  directoryApps: DirectoryAppItem[];
  moduleLinks: Array<{ module_key: string; name: string }>;
  compiledPluginMenuGroups: PluginRegisteredMenuGroup[];
  compiledPluginMenus: PluginRegisteredMenu[];
  tenantAppMenus: TenantAppMenuItem[];
  activeApp: AppLauncherItem;
  activeBranding: EnterpriseBrandingState;
  adminInitials: string;
  adminAvatarUrl: string | null;
  adminMfaEnabled: boolean;
  adminOidcProvider: string | null;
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

const CONTEXT_CACHE_TTL_MS = 10_000;
const MISSING_SETTING = Symbol('MISSING_SETTING');
const settingsValueCache = new BoundedTtlMap<string, string | typeof MISSING_SETTING>(500, CONTEXT_CACHE_TTL_MS);
const brandingRowCache = new BoundedTtlMap<
  string,
  { row: BrandingDbRow | undefined; hasHeader: boolean; hasCollapse: boolean; hasFavicon: boolean }
>(250, CONTEXT_CACHE_TTL_MS);
const enterpriseMetaCache = new BoundedTtlMap<string, unknown>(500, CONTEXT_CACHE_TTL_MS);
const requestViewDataCache = new WeakMap<FastifyRequest, Map<string, Promise<EnterpriseLayoutData>>>();
const requestActiveTenantCache = new WeakMap<
  FastifyRequest,
  { key: string; promise: Promise<{ activeTenant: TenantSummary; authorizedTenants: TenantSummary[] }> }
>();

export function invalidateEnterpriseContextCache(prefix?: string): void {
  if (prefix) {
    enterpriseMetaCache.deleteMatching((k) => k.includes(prefix));
  } else {
    enterpriseMetaCache.clear();
  }
}

export function invalidateSettingsCache(key?: string): void {
  if (key) {
    settingsValueCache.deleteMatching((k) => k === key || k.endsWith(`:${key}`));
  } else {
    settingsValueCache.clear();
  }
}

export function invalidateBrandingCache(tenantId?: string): void {
  if (tenantId) {
    brandingRowCache.deleteMatching((k) => k === tenantId || k.endsWith(`:${tenantId}`));
  } else {
    brandingRowCache.clear();
  }
}

export async function getSettingValue(ctx: AppContext, key: string, fallback: string): Promise<string> {
  if (!ctx.dbManager.isConnected()) return fallback;
  const cacheKey = `${ctx.paths.appRoot}:${key}`;
  const hit = settingsValueCache.get(cacheKey);
  if (hit !== undefined) {
    return hit === MISSING_SETTING ? fallback : hit;
  }
  const db = ctx.dbManager.get();
  const res = await db.query<{ setting_value: string }>(
    `SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`,
    [key]
  );
  if (res.rows[0]) {
    const val = res.rows[0].setting_value;
    settingsValueCache.set(cacheKey, val, CONTEXT_CACHE_TTL_MS);
    return val;
  }
  // Negative cache missing keys briefly to avoid repeated DB lookups (DB-12)
  settingsValueCache.set(cacheKey, MISSING_SETTING, CONTEXT_CACHE_TTL_MS);
  return fallback;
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
  settingsValueCache.set(`${ctx.paths.appRoot}:${key}`, value, CONTEXT_CACHE_TTL_MS);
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
  const requestedId = String(session.activeTenantId || req.cookies?.[ACTIVE_TENANT_COOKIE] || '').trim();
  const cacheKey = `${session.adminId}:${session.role}:${requestedId}`;
  const cached = requestActiveTenantCache.get(req);
  if (cached && cached.key === cacheKey) {
    return cached.promise;
  }

  const promise = (async () => {
    const authorizedTenants = await getAuthorizedTenants(ctx, session.adminId, session.role);
    const matched = authorizedTenants.find((t) => t.tenant_id === requestedId);
    if (matched) {
      return { activeTenant: matched, authorizedTenants };
    }
    const fallback = authorizedTenants[0] || {
      tenant_id: PRIMARY_TENANT_ID,
      name: ctx.configStore.get()?.siteName || 'Primary Organization',
      slug: 'primary-organization',
      status: 'active',
      is_primary: 1,
      central_ref: null,
      contact_email: session.email,
      created_at: new Date().toISOString(),
    };
    return { activeTenant: fallback, authorizedTenants };
  })();

  requestActiveTenantCache.set(req, { key: cacheKey, promise });
  return promise;
}

export function resolvePanelMode(req: FastifyRequest): PanelMode {
  if (req.cmsSession && req.cmsSession.role !== 'super_admin') {
    return 'tenant_admin';
  }
  const raw = String(req.cookies?.[ACTIVE_PANEL_COOKIE] || '').trim();
  if (raw === 'tenant_admin' || /^\/(admin|app)(?:[/?]|$)/.test(req.url)) return 'tenant_admin';
  return 'super_admin';
}

export function setTenantCookie(req: FastifyRequest, reply: FastifyReply, tenantId: string): void {
  reply.setCookie(ACTIVE_TENANT_COOKIE, tenantId, resolveCookieOptions(req, 60 * 60 * 24 * 30, true));
}

export function setPanelCookie(req: FastifyRequest, reply: FastifyReply, mode: PanelMode): void {
  reply.setCookie(ACTIVE_PANEL_COOKIE, mode, resolveCookieOptions(req, 60 * 60 * 24 * 30, true));
}

function brandingFileExists(ctx: AppContext, tenantId: string, ref: string | null | undefined): boolean {
  if (!ref) return false;
  const brandingRoot = path.resolve(ctx.paths.storageDir, 'branding', tenantId);
  const full = path.resolve(brandingRoot, path.basename(ref));
  return full.startsWith(brandingRoot + path.sep) && fs.existsSync(full);
}

function brandingSlotActive(ctx: AppContext, tenantId: string, fileId: string | null | undefined, ref: string | null | undefined): boolean {
  if (fileId && fileId.startsWith('fil_')) return true;
  if (ref && ref.startsWith('fil_')) return true;
  return brandingFileExists(ctx, tenantId, ref);
}

interface BrandingDbRow {
  theme_slug: string;
  primary_color: string;
  accent_color: string;
  logo_file_id: string | null;
  header_logo_ref?: string | null;
  collapse_logo_ref?: string | null;
  favicon_ref?: string | null;
  header_logo_file_id?: string | null;
  collapse_logo_file_id?: string | null;
  favicon_file_id?: string | null;
  updated_at: string;
}

async function resolveTenantBrandingResolved(
  ctx: AppContext,
  tenantId: string
): Promise<{ row: BrandingDbRow | undefined; hasHeader: boolean; hasCollapse: boolean; hasFavicon: boolean }> {
  const cacheKey = `${ctx.paths.appRoot}:${tenantId}`;
  const hit = brandingRowCache.get(cacheKey);
  if (hit !== undefined) {
    return hit;
  }
  const db = ctx.dbManager.get();
  let row: BrandingDbRow | undefined;
  try {
    const brandingRes = await db.query<BrandingDbRow>(
      `SELECT theme_slug, primary_color, accent_color, logo_file_id,
              header_logo_ref, collapse_logo_ref, favicon_ref,
              header_logo_file_id, collapse_logo_file_id, favicon_file_id, updated_at
         FROM ${db.table('tenant_branding')}
        WHERE tenant_id = ?
        ORDER BY updated_at DESC, id DESC
        LIMIT 1`,
      [tenantId]
    );
    row = brandingRes.rows[0];
  } catch {
    try {
      const midRes = await db.query<BrandingDbRow>(
        `SELECT theme_slug, primary_color, accent_color, logo_file_id, header_logo_ref, collapse_logo_ref, favicon_ref, updated_at
           FROM ${db.table('tenant_branding')}
          WHERE tenant_id = ?
          ORDER BY updated_at DESC, id DESC
          LIMIT 1`,
        [tenantId]
      );
      row = midRes.rows[0];
    } catch {
      const fallbackRes = await db.query<BrandingDbRow>(
        `SELECT theme_slug, primary_color, accent_color, logo_file_id, updated_at
           FROM ${db.table('tenant_branding')}
          WHERE tenant_id = ?
          ORDER BY updated_at DESC, id DESC
          LIMIT 1`,
        [tenantId]
      );
      row = fallbackRes.rows[0];
    }
  }
  const resolved = {
    row,
    hasHeader: Boolean(row && brandingSlotActive(ctx, tenantId, row.header_logo_file_id, row.header_logo_ref)),
    hasCollapse: Boolean(row && brandingSlotActive(ctx, tenantId, row.collapse_logo_file_id, row.collapse_logo_ref)),
    hasFavicon: Boolean(row && brandingSlotActive(ctx, tenantId, row.favicon_file_id, row.favicon_ref)),
  };
  brandingRowCache.set(cacheKey, resolved, CONTEXT_CACHE_TTL_MS);
  return resolved;
}

export async function getPublicPrimaryBranding(ctx: AppContext, primaryTenantIdOverride?: string): Promise<EnterpriseBrandingState> {
  const defaultState: EnterpriseBrandingState = {
    theme_slug: 'baskethunt-enterprise',
    primary_color: '#FF6B00',
    accent_color: '#111318',
    logo_file_id: null,
    header_logo_ref: null,
    collapse_logo_ref: null,
    favicon_ref: null,
    headerLogoUrl: cmsAssetUrl(ctx.paths, 'images/brand/web-logo-330.png'),
    collapseLogoUrl: cmsAssetUrl(ctx.paths, 'images/brand/site-icon-64.png'),
    faviconUrl: cmsAssetUrl(ctx.paths, 'images/brand/site-icon-32.png'),
    hasCustomHeaderLogo: false,
    hasCustomCollapseLogo: false,
    hasCustomFavicon: false,
  };
  if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
    return defaultState;
  }
  const primaryId =
    primaryTenantIdOverride ??
    (await cachedEnterpriseQuery(`${ctx.paths.appRoot}:primary_tenant_id`, () => getPrimaryTenantId(ctx.dbManager.get())));
  const { row, hasHeader, hasCollapse, hasFavicon } = await resolveTenantBrandingResolved(ctx, primaryId);
  if (!row) return defaultState;
  const versionTag = encodeURIComponent(row.updated_at || '1');
  const headerRef = hasHeader ? (row.header_logo_file_id || row.header_logo_ref || null) : null;
  const collapseRef = hasCollapse ? (row.collapse_logo_file_id || row.collapse_logo_ref || null) : null;
  const faviconRef = hasFavicon ? (row.favicon_file_id || row.favicon_ref || null) : null;
  return {
    theme_slug: row.theme_slug || 'baskethunt-enterprise',
    primary_color: row.primary_color || '#FF6B00',
    accent_color: row.accent_color || '#111318',
    logo_file_id: row.logo_file_id || null,
    header_logo_ref: headerRef,
    collapse_logo_ref: collapseRef,
    favicon_ref: faviconRef,
    headerLogoUrl: hasHeader ? `/branding/public/header_logo?v=${versionTag}&variant=header_logo` : cmsAssetUrl(ctx.paths, 'images/brand/web-logo-330.png'),
    collapseLogoUrl: hasCollapse ? `/branding/public/collapse_logo?v=${versionTag}&variant=collapse_logo` : cmsAssetUrl(ctx.paths, 'images/brand/site-icon-64.png'),
    faviconUrl: hasFavicon ? `/branding/public/favicon?v=${versionTag}` : cmsAssetUrl(ctx.paths, 'images/brand/site-icon-32.png'),
    hasCustomHeaderLogo: hasHeader,
    hasCustomCollapseLogo: hasCollapse,
    hasCustomFavicon: hasFavicon,
  };
}

export async function buildEnterpriseViewData(
  req: FastifyRequest,
  ctx: AppContext,
  overridePanel?: PanelMode
): Promise<EnterpriseLayoutData> {
  const effectiveKey = `${overridePanel || 'auto'}:${req.cmsSession?.adminId || 0}:${req.cmsSession?.activeTenantId || ''}`;
  let perReq = requestViewDataCache.get(req);
  if (!perReq) {
    perReq = new Map();
    requestViewDataCache.set(req, perReq);
  }
  const existingPromise = perReq.get(effectiveKey);
  if (existingPromise) return existingPromise;

  const work = buildEnterpriseViewDataInternal(req, ctx, overridePanel);
  perReq.set(effectiveKey, work);
  return work;
}

async function cachedEnterpriseQuery<T>(cacheKey: string, loader: () => Promise<T>): Promise<T> {
  const hit = enterpriseMetaCache.get(cacheKey);
  if (hit !== undefined) {
    return hit as T;
  }
  const value = await loader();
  enterpriseMetaCache.set(cacheKey, value, CONTEXT_CACHE_TTL_MS);
  return value;
}

async function buildEnterpriseViewDataInternal(
  req: FastifyRequest,
  ctx: AppContext,
  overridePanel?: PanelMode
): Promise<EnterpriseLayoutData> {
  const session = req.cmsSession!;
  const cfg = ctx.configStore.get()!;
  const db = ctx.dbManager.get();

  const [operatingMode, tenantInfo, singleApp] = await Promise.all([
    getOperatingMode(ctx),
    resolveActiveTenant(req, ctx),
    cachedEnterpriseQuery(`${ctx.paths.appRoot}:app:${DEFAULT_APP_ID}`, async () => {
      const appsRes = await db.query<AppLauncherItem>(
        `SELECT app_id, slug, name, description, launch_url, theme_slug, status
           FROM ${db.table('applications')}
          WHERE app_id = ?
          LIMIT 1`,
        [DEFAULT_APP_ID]
      );
      return (
        appsRes.rows[0] || {
          app_id: DEFAULT_APP_ID,
          slug: 'central-cms',
          name: cfg.siteName || 'BasketHunt Application',
          description: 'Standalone single-application CMS installation.',
          launch_url: '/admin',
          theme_slug: 'baskethunt-enterprise',
          status: 'active',
        }
      );
    }),
  ]);

  const activeTenantId = tenantInfo.activeTenant.tenant_id;

  const { row: brandingRow, hasHeader, hasCollapse, hasFavicon } = await resolveTenantBrandingResolved(ctx, activeTenantId);
  const versionTag = encodeURIComponent(brandingRow?.updated_at || '1');
  const encodedTenant = encodeURIComponent(activeTenantId);
  const headerRef = hasHeader ? (brandingRow?.header_logo_file_id || brandingRow?.header_logo_ref || null) : null;
  const collapseRef = hasCollapse ? (brandingRow?.collapse_logo_file_id || brandingRow?.collapse_logo_ref || null) : null;
  const faviconRef = hasFavicon ? (brandingRow?.favicon_file_id || brandingRow?.favicon_ref || null) : null;

  const activeBranding: EnterpriseBrandingState = {
    theme_slug: brandingRow?.theme_slug || 'baskethunt-enterprise',
    primary_color: brandingRow?.primary_color || '#FF6B00',
    accent_color: brandingRow?.accent_color || '#111318',
    logo_file_id: brandingRow?.logo_file_id || null,
    header_logo_ref: headerRef,
    collapse_logo_ref: collapseRef,
    favicon_ref: faviconRef,
    headerLogoUrl: hasHeader
      ? `/branding/assets/${encodedTenant}/header_logo?v=${versionTag}&variant=header_logo`
      : cmsAssetUrl(ctx.paths, 'images/brand/web-logo-330.png'),
    collapseLogoUrl: hasCollapse
      ? `/branding/assets/${encodedTenant}/collapse_logo?v=${versionTag}&variant=collapse_logo`
      : cmsAssetUrl(ctx.paths, 'images/brand/site-icon-64.png'),
    faviconUrl: hasFavicon
      ? `/branding/assets/${encodedTenant}/favicon?v=${versionTag}`
      : cmsAssetUrl(ctx.paths, 'images/brand/site-icon-32.png'),
    hasCustomHeaderLogo: hasHeader,
    hasCustomCollapseLogo: hasCollapse,
    hasCustomFavicon: hasFavicon,
  };

  let adminAvatarUrl: string | null = null;
  let adminMfaEnabled = false;
  let adminOidcProvider: string | null = null;
  let directoryApps: DirectoryAppItem[] = [];
  try {
    let meta:
      | {
          avatar_ref: string | null;
          avatar_file_id?: string | null;
          mfa_enabled: number;
          oidc_provider: string | null;
          directory_apps_json?: string | null;
          updated_at: string;
        }
      | undefined;
    if (session.adminMetaLoaded) {
      meta = {
        avatar_ref: session.avatarRef ?? null,
        avatar_file_id: session.avatarFileId ?? null,
        mfa_enabled: session.mfaEnabled ? 1 : 0,
        oidc_provider: session.oidcProvider ?? null,
        directory_apps_json: session.directoryAppsJson ?? null,
        updated_at: session.adminUpdatedAt || '1',
      };
    } else try {
      const adminMeta = await db.query<{
        avatar_ref: string | null;
        avatar_file_id: string | null;
        mfa_enabled: number;
        oidc_provider: string | null;
        directory_apps_json: string | null;
        updated_at: string;
      }>(
        `SELECT avatar_ref, avatar_file_id, mfa_enabled, oidc_provider, directory_apps_json, updated_at
           FROM ${db.table('administrators')}
          WHERE id = ?
          LIMIT 1`,
        [session.adminId]
      );
      meta = adminMeta.rows[0];
    } catch {
      try {
        const adminMeta = await db.query<{
          avatar_ref: string | null;
          mfa_enabled: number;
          oidc_provider: string | null;
          directory_apps_json: string | null;
          updated_at: string;
        }>(
          `SELECT avatar_ref, mfa_enabled, oidc_provider, directory_apps_json, updated_at
             FROM ${db.table('administrators')}
            WHERE id = ?
            LIMIT 1`,
          [session.adminId]
        );
        meta = adminMeta.rows[0];
      } catch {
        const adminMeta = await db.query<{
          avatar_ref: string | null;
          mfa_enabled: number;
          oidc_provider: string | null;
          updated_at: string;
        }>(
          `SELECT avatar_ref, mfa_enabled, oidc_provider, updated_at
             FROM ${db.table('administrators')}
            WHERE id = ?
            LIMIT 1`,
          [session.adminId]
        );
        meta = adminMeta.rows[0];
      }
    }
    if (meta) {
      adminMfaEnabled = Boolean(meta.mfa_enabled);
      adminOidcProvider = meta.oidc_provider || null;
      if (meta.directory_apps_json) {
        try {
          const parsedApps = JSON.parse(meta.directory_apps_json) as unknown;
          if (Array.isArray(parsedApps)) {
            directoryApps = parsedApps
              .filter((item): item is DirectoryAppItem => {
                if (!item || typeof item !== 'object') return false;
                const rec = item as Record<string, unknown>;
                const url = String(rec.launchUrl || '').trim();
                return Boolean(rec.name && url && (/^https?:\/\//i.test(url) || url.startsWith('/')));
              })
              .slice(0, 24);
          }
        } catch {
          directoryApps = [];
        }
      }
      if (meta.avatar_file_id || (meta.avatar_ref && meta.avatar_ref.startsWith('fil_'))) {
        adminAvatarUrl = `/profile/avatar/${session.adminId}?v=${encodeURIComponent(meta.updated_at || '1')}&variant=avatar_80`;
      } else if (meta.avatar_ref) {
        const avatarRoot = path.resolve(ctx.paths.storageDir, 'avatars', String(session.adminId));
        const avatarFile = path.resolve(avatarRoot, path.basename(meta.avatar_ref));
        if (avatarFile.startsWith(avatarRoot + path.sep) && fs.existsSync(avatarFile)) {
          adminAvatarUrl = `/profile/avatar/${session.adminId}?v=${encodeURIComponent(meta.updated_at || '1')}&variant=avatar_80`;
        }
      }
    }
  } catch {
    // Migration 0004/0005/0006 may not yet be present in early bootstrap tests
  }

  let tenantAppMenus: TenantAppMenuItem[] = [];
  try {
    tenantAppMenus = await cachedEnterpriseQuery(`${ctx.paths.appRoot}:plugins:active`, async () => {
      const plugRes = await db.query<{
        plugin_id: string;
        name: string;
        version: string;
        description: string | null;
      }>(
        `SELECT plugin_id, name, version, description
           FROM ${db.table('plugins')}
          WHERE status = 'active' AND compliance_status = 'verified'
          ORDER BY name ASC`
      );
      return plugRes.rows.map((p) => ({
        pluginId: p.plugin_id,
        name: p.name,
        version: p.version,
        description: p.description,
      }));
    });
  } catch {
    tenantAppMenus = [];
  }

  const effectivePanelMode: PanelMode =
    session.role === 'super_admin' ? (overridePanel || resolvePanelMode(req)) : 'tenant_admin';

  const moduleLinks =
    effectivePanelMode === 'super_admin' && session.role === 'super_admin'
      ? await cachedEnterpriseQuery(`${ctx.paths.appRoot}:modules:links`, async () => {
          const res = await db.query<{ module_key: string; name: string }>(
            `SELECT module_key, name FROM ${db.table('detachable_modules')} ORDER BY module_number`
          );
          return res.rows;
        })
      : [];

  const scopeMatches = (scope: string) =>
    effectivePanelMode === 'super_admin'
      ? scope === 'super_admin' || scope === 'both'
      : scope === 'tenant_admin' || scope === 'both';

  const canSeeMenuItem = async (pluginId: string, permission?: string) => {
    if (!permission || session.role === 'super_admin') return true;
    return await hasPluginPermission(db, {
      role: session.role,
      tenantId: tenantInfo.activeTenant.tenant_id,
      pluginId,
      permissionCode: permission,
    }).catch(() => false);
  };

  const rawGroups = getLoadedCompiledPluginMenuGroups().filter((g) => scopeMatches(g.scope));
  const compiledPluginMenuGroups: PluginRegisteredMenuGroup[] = [];
  const groupedPaths = new Set<string>();
  for (const g of rawGroups) {
    const visibleItems: PluginRegisteredMenu[] = [];
    for (const item of g.items) {
      if (!scopeMatches(item.scope)) continue;
      if (!(await canSeeMenuItem(item.pluginId, item.permission))) continue;
      visibleItems.push(item);
      groupedPaths.add(`${item.pluginId}:${item.path}`);
    }
    if (visibleItems.length > 0) {
      compiledPluginMenuGroups.push({ ...g, items: visibleItems });
    }
  }

  const compiledPluginMenus: PluginRegisteredMenu[] = [];
  for (const m of getLoadedCompiledPluginMenus()) {
    if (!scopeMatches(m.scope)) continue;
    if (groupedPaths.has(`${m.pluginId}:${m.path}`)) continue;
    if (!(await canSeeMenuItem(m.pluginId, m.permission))) continue;
    compiledPluginMenus.push(m);
  }

  return {
    operatingMode,
    panelMode: effectivePanelMode,
    activeTenant: tenantInfo.activeTenant,
    authorizedTenants: tenantInfo.authorizedTenants,
    authorizedApps: [singleApp],
    directoryApps,
    moduleLinks,
    compiledPluginMenuGroups,
    compiledPluginMenus,
    tenantAppMenus,
    activeApp: singleApp,
    activeBranding,
    adminInitials: computeInitials(session.fullName),
    adminAvatarUrl,
    adminMfaEnabled,
    adminOidcProvider,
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
