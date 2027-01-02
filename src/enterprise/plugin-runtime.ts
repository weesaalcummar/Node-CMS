import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { buildEnterpriseViewData, resolveActiveTenant } from './enterprise-context.js';
import {
  assertPluginIdAllowed,
  checkPluginDependencies,
  isPluginEnabledForTenant,
  readInstalledManifest,
  sortPluginsTopologically,
  verifyInstalledPackage,
} from './plugin-hardening.js';
import {
  RESERVED_ADMIN_MOUNTS,
  type PluginCurrentPointer,
  type PluginPackageService,
} from './plugin-package-service.js';
import { hasPluginPermission } from './plugin-permissions.js';
import {
  CMS_PLUGIN_SDK_VERSION,
  globalPluginServiceRegistry,
  type PluginServiceMetadata,
} from './plugin-service-registry.js';
import {
  globalDashboardWidgetRegistry,
  type DashboardWidgetRegistration,
  type RegisteredDashboardWidget,
} from './dashboard-widget-registry.js';
import type {
  BackgroundTaskRecord,
  StartBackgroundTaskInput,
} from '../services/background-task-service.js';
import { resolveConfinedPath } from '../utilities/fs-safe.js';

export interface PluginRegisteredMenu {
  pluginId: string;
  label: string;
  path: string;
  scope: 'super_admin' | 'tenant_admin' | 'both';
  activeNav?: string;
  icon?: string;
  order?: number;
  permission?: string;
}

export interface PluginRegisteredMenuGroup {
  pluginId: string;
  id: string;
  label: string;
  icon?: string;
  order: number;
  scope: 'super_admin' | 'tenant_admin' | 'both';
  routePrefix?: string;
  defaultExpanded?: boolean;
  items: PluginRegisteredMenu[];
}

export interface PluginAdminViewOptions {
  title: string;
  topbarTitle?: string;
  activeNav?: string;
  heading?: string;
  breadcrumbs?: Array<{ label: string; href?: string }>;
  bodyHtml: string;
}

export interface PluginSdkContext {
  readonly sdkVersion: '1.2';
  readonly sdkFullVersion: string;
  readonly hasCapability: (capability: string) => boolean;
  readonly pluginId: string;
  readonly version: string;
  readonly adminBasePath: string;
  readonly db: () => ReturnType<AppContext['dbManager']['get']>;
  readonly logger: AppContext['logger'];
  readonly audit: AppContext['audit'];
  readonly table: (shortName: string) => string;
  readonly requireAuth: (req: FastifyRequest, reply: FastifyReply) => boolean;
  readonly requireCsrf: (req: FastifyRequest, token: string) => void;
  readonly resolveTenant: (req: FastifyRequest) => ReturnType<typeof resolveActiveTenant>;
  readonly hasPermission: (req: FastifyRequest, permissionCode: string) => Promise<boolean>;
  readonly hasPluginPermission: (req: FastifyRequest, permissionCode: string) => Promise<boolean>;
  readonly requirePermission: (req: FastifyRequest, reply: FastifyReply, permissionCode: string) => Promise<boolean>;
  readonly registerService: <T>(
    name: string,
    version: string,
    implementation: T,
    description?: string
  ) => PluginServiceMetadata;
  readonly getService: <T = unknown>(name: string, requiredVersionRange?: string) => T | null;
  readonly hasService: (name: string, requiredVersionRange?: string) => boolean;
  readonly dashboard: {
    readonly registerWidget: (widget: DashboardWidgetRegistration) => RegisteredDashboardWidget;
    readonly invalidateWidget: (widgetId?: string) => number;
    readonly listWidgets: () => RegisteredDashboardWidget[];
  };
  readonly startBackgroundTask: (
    input: Omit<StartBackgroundTaskInput, 'category'> & { category?: string }
  ) => { task: BackgroundTaskRecord; deduplicated: boolean };
  readonly getBackgroundTask: (taskId: string) => BackgroundTaskRecord | null;
  readonly listBackgroundTasks: (limit?: number) => BackgroundTaskRecord[];
  readonly registerRoute: (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    routePath: string,
    handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> | unknown
  ) => void;
  readonly registerAdminRoute: (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    routePath: string,
    handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> | unknown
  ) => void;
  readonly registerMenu: (menu: {
    label: string;
    path: string;
    scope?: 'super_admin' | 'tenant_admin' | 'both';
    activeNav?: string;
    icon?: string;
    order?: number;
    permission?: string;
  }) => void;
  readonly registerMenuGroup: (group: {
    id: string;
    label: string;
    icon?: string;
    order?: number;
    scope?: 'super_admin' | 'tenant_admin' | 'both';
    routePrefix?: string;
    defaultExpanded?: boolean;
    items: Array<{
      label: string;
      path: string;
      scope?: 'super_admin' | 'tenant_admin' | 'both';
      activeNav?: string;
      icon?: string;
      order?: number;
      permission?: string;
    }>;
  }) => void;
  readonly onCleanup: (fn: () => Promise<void> | void) => void;
  readonly renderPage: (reply: FastifyReply, title: string, bodyHtml: string) => FastifyReply;
  readonly renderAdminView: (req: FastifyRequest, reply: FastifyReply, options: PluginAdminViewOptions) => Promise<FastifyReply>;
}

export interface LoadedCompiledPlugin {
  pluginId: string;
  name: string;
  version: string;
  publisherId: string;
  keyId: string;
  status: 'active' | 'failed';
  error?: string;
  loadedAt: string;
  initDurationMs: number;
  menus: PluginRegisteredMenu[];
  menuGroups?: PluginRegisteredMenuGroup[];
}

const loadedPluginsRegistry = new Map<string, LoadedCompiledPlugin>();
const registeredRouteKeys = new Set<string>();
const cleanupCallbacks: Array<{ pluginId: string; fn: () => Promise<void> | void }> = [];

export function getLoadedCompiledPlugins(): LoadedCompiledPlugin[] {
  return Array.from(loadedPluginsRegistry.values());
}

export function getLoadedCompiledPluginMenuGroups(): PluginRegisteredMenuGroup[] {
  const out: PluginRegisteredMenuGroup[] = [];
  for (const p of loadedPluginsRegistry.values()) {
    if (p.status === 'active' && p.menuGroups?.length) {
      out.push(...p.menuGroups);
    }
  }
  return out.sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
}

export function getLoadedCompiledPluginMenus(): PluginRegisteredMenu[] {
  const out: PluginRegisteredMenu[] = [];
  for (const p of loadedPluginsRegistry.values()) {
    if (p.status === 'active') {
      out.push(...p.menus);
    }
  }
  return out.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.label.localeCompare(b.label));
}

export async function runPluginCleanups(): Promise<void> {
  const list = cleanupCallbacks.splice(0, cleanupCallbacks.length);
  for (const item of list.reverse()) {
    try {
      await item.fn();
    } catch {
      // swallow cleanup errors so shutdown completes reliably
    }
  }
  globalPluginServiceRegistry.clear();
  globalDashboardWidgetRegistry.unregisterByOwner('*');
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Loads all active, Ed25519-verified compiled plugins stored under <sharedRoot>/plugins/installed/.
 *
 * SECURITY MODEL NOTE:
 * In-process JavaScript execution is NOT a security sandbox.
 * Therefore, this loader re-verifies the Ed25519 publisher signature and 100% per-file SHA-256
 * checksums against `trusted_plugin_publishers` on EVERY startup before importing plugin code.
 * Faulty, incompatible, cyclic, or timed-out plugins are quarantined (status='failed') so they
 * never prevent CMS startup. Set BH_SAFE_MODE=true to bypass all compiled plugin execution.
 */
export async function loadActiveCompiledPlugins(
  app: FastifyInstance,
  ctx: AppContext,
  pkgService: PluginPackageService
): Promise<LoadedCompiledPlugin[]> {
  await runPluginCleanups();
  loadedPluginsRegistry.clear();
  registeredRouteKeys.clear();

  app.addHook('onClose', async () => {
    await runPluginCleanups();
  });

  if (process.env.BH_SAFE_MODE === 'true') {
    ctx.logger.warn('plugins', 'BH_SAFE_MODE=true — skipping compiled plugin runtime loading.');
    return [];
  }
  if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
    return [];
  }

  const storage = pkgService.getStoragePaths();
  if (!fs.existsSync(storage.installedDir)) {
    return [];
  }

  const db = ctx.dbManager.get();
  const hasTrustTable = await db.tableExists('trusted_plugin_publishers').catch(() => false);
  if (!hasTrustTable) {
    return [];
  }

  // Gather active pointers and sort topologically by declared dependencies
  const activePtrs = new Map<string, PluginCurrentPointer>();
  const graphNodes: Array<{ pluginId: string; dependencies: Record<string, string> }> = [];
  for (const dirEntry of fs.readdirSync(storage.installedDir, { withFileTypes: true })) {
    if (!dirEntry.isDirectory()) continue;
    const pluginId = dirEntry.name;
    const ptr = pkgService.getPluginPointer(pluginId);
    if (!ptr || ptr.status !== 'active') continue;
    activePtrs.set(pluginId, ptr);
    const mf = readInstalledManifest(pkgService, pluginId, ptr.activeVersion);
    graphNodes.push({ pluginId, dependencies: mf?.dependencies || {} });
  }

  const { ordered, cyclic } = sortPluginsTopologically(graphNodes);
  const cyclicSet = new Set(cyclic);
  const results: LoadedCompiledPlugin[] = [];

  for (const pluginId of ordered) {
    const ptr = activePtrs.get(pluginId);
    if (!ptr) continue;

    if (cyclicSet.has(pluginId)) {
      const failed: LoadedCompiledPlugin = {
        pluginId,
        name: pluginId,
        version: ptr.activeVersion,
        publisherId: ptr.publisherId,
        keyId: ptr.keyId,
        status: 'failed',
        error: 'Circular dependency detected; plugin quarantined.',
        loadedAt: new Date().toISOString(),
        initDurationMs: 0,
        menus: [],
      };
      await pkgService.setPluginStatus(pluginId, 'failed', 'system-runtime').catch(() => {});
      loadedPluginsRegistry.set(pluginId, failed);
      results.push(failed);
      continue;
    }

    const loaded = await loadSingleCompiledPlugin(app, ctx, pkgService, ptr);
    loadedPluginsRegistry.set(pluginId, loaded);
    results.push(loaded);
  }
  return results;
}

async function loadSingleCompiledPlugin(
  app: FastifyInstance,
  ctx: AppContext,
  pkgService: PluginPackageService,
  ptr: PluginCurrentPointer
): Promise<LoadedCompiledPlugin> {
  const startedAt = Date.now();
  const initTimeoutMs = Math.max(500, Math.min(30_000, Number(process.env.BH_PLUGIN_INIT_TIMEOUT_MS || '5000')));
  const storage = pkgService.getStoragePaths();
  const pluginRoot = resolveConfinedPath(storage.installedDir, ptr.pluginId);
  const releaseDir = resolveConfinedPath(path.join(pluginRoot, 'releases'), ptr.activeVersion);

  const fail = async (reason: string, name = ptr.pluginId): Promise<LoadedCompiledPlugin> => {
    // Clear any stale services owned by this plugin before (re)loading
    globalPluginServiceRegistry.unregisterByOwner(ptr.pluginId);
    globalDashboardWidgetRegistry.unregisterByOwner(ptr.pluginId);
    // Automatic recovery: if a previous working release exists on disk, restore it + DB snapshot & reload!
    if (ptr.previousVersion && ptr.previousVersion !== ptr.activeVersion) {
      const prevDir = resolveConfinedPath(path.join(pluginRoot, 'releases'), ptr.previousVersion);
      if (fs.existsSync(prevDir)) {
        ctx.logger.warn(
          'plugins',
          `Plugin ${ptr.pluginId}@${ptr.activeVersion} failed (${reason}); automatically rolling back to v${ptr.previousVersion}.`
        );
        const journal = pkgService.readUpgradeJournal(ptr.pluginId);
        if (journal && journal.fromVersion === ptr.previousVersion && journal.tableSnapshots?.length > 0) {
          try {
            await pkgService.restorePluginTables(ctx.dbManager.get(), journal.tableSnapshots, ptr.pluginId);
          } catch (restoreErr) {
            ctx.logger.error('plugins', `Schema restore during auto-rollback failed: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`);
          }
        }
        const rolledBackPtr: PluginCurrentPointer = {
          ...ptr,
          activeVersion: ptr.previousVersion,
          previousVersion: null,
          pendingVerification: false,
          lastError: reason,
          status: 'active',
          activatedAt: new Date().toISOString(),
          updatedBy: 'system-auto-recovery',
        };
        const { atomicWriteJson } = await import('../utilities/fs-safe.js');
        atomicWriteJson(path.join(pluginRoot, 'current.json'), rolledBackPtr, 0o640);
        if (journal) {
          pkgService.writeUpgradeJournal({
            ...journal,
            stage: 'failed_recovered',
            tableSnapshots: [],
            updatedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
            error: reason,
          });
        }
        await ctx.audit.log({
          eventType: 'plugin.auto_rollback',
          actorEmail: 'system-auto-recovery',
          summary: `Auto-rolled back plugin ${ptr.pluginId} from failed v${ptr.activeVersion} to working v${ptr.previousVersion}: ${reason}`.slice(0, 250),
        }).catch(() => {});
        return await loadSingleCompiledPlugin(app, ctx, pkgService, rolledBackPtr);
      }
    }

    ctx.logger.error('plugins', `Quarantined plugin ${ptr.pluginId}@${ptr.activeVersion}: ${reason}`);
    await pkgService.setPluginStatus(ptr.pluginId, 'failed', 'system-runtime').catch(() => {});
    return {
      pluginId: ptr.pluginId,
      name,
      version: ptr.activeVersion,
      publisherId: ptr.publisherId,
      keyId: ptr.keyId,
      status: 'failed',
      error: reason,
      loadedAt: new Date().toISOString(),
      initDurationMs: Date.now() - startedAt,
      menus: [],
    };
  };

  try {
    assertPluginIdAllowed(ptr.pluginId);
    const db = ctx.dbManager.get();

    // Full integrity & active publisher re-verification for EVERY file in the release dir
    const verification = await verifyInstalledPackage(pkgService, db, ptr.pluginId, ptr.activeVersion);
    if (!verification.ok || !verification.manifest) {
      return await fail(verification.error || 'Package verification failed', verification.manifest?.name);
    }
    const manifest = verification.manifest;

    // Validate optional SDK version requirement before initializing plugin code
    if (manifest.sdkVersion) {
      const semverMod = await import('semver');
      const sdkRange = /^\d+\.\d+$/.test(manifest.sdkVersion.trim())
        ? `^${manifest.sdkVersion.trim()}.0`
        : manifest.sdkVersion;
      if (!semverMod.default.satisfies(CMS_PLUGIN_SDK_VERSION, sdkRange)) {
        return await fail(
          `Plugin requires Plugin SDK ${manifest.sdkVersion} (CMS provides SDK v${CMS_PLUGIN_SDK_VERSION}).`,
          manifest.name
        );
      }
    }

    // Clear any stale services previously registered by this plugin before re-registering
    globalPluginServiceRegistry.unregisterByOwner(manifest.pluginId);
    globalDashboardWidgetRegistry.unregisterByOwner(manifest.pluginId);

    // Dependency validation before loading
    const depCheck = checkPluginDependencies(pkgService, manifest);
    if (!depCheck.ok) {
      return await fail(depCheck.errors.join(' '), manifest.name);
    }

    const entryPath = resolveConfinedPath(releaseDir, manifest.entryPoint);
    const adminMount = manifest.adminMount && !RESERVED_ADMIN_MOUNTS.has(manifest.adminMount)
      ? manifest.adminMount
      : manifest.pluginId;
    const allowedAppPrefix = `/app/${manifest.pluginId}`;
    const allowedAdminPrefix = `/admin/${adminMount}`;
    const allowedApiPrefix = `/api/v1/plugins/${manifest.pluginId}`;
    const menus: PluginRegisteredMenu[] = [];
    const menuGroups: PluginRegisteredMenuGroup[] = [];
    const pendingRoutes: Array<{
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      url: string;
      routeKey: string;
      handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> | unknown;
    }> = [];
    const pendingRouteKeys = new Set<string>();
    const safeTablePrefix = manifest.pluginId.replace(/[^a-z0-9]/g, '_').slice(0, 20);

    const queuePluginRoute = (
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      routePath: string,
      handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> | unknown,
      adminOnly: boolean
    ) => {
      const normalized = routePath.startsWith('/') ? routePath : `/${routePath}`;
      const inAppScope = normalized === allowedAppPrefix || normalized.startsWith(`${allowedAppPrefix}/`);
      const inAdminScope = normalized === allowedAdminPrefix || normalized.startsWith(`${allowedAdminPrefix}/`);
      const inApiScope = normalized === allowedApiPrefix || normalized.startsWith(`${allowedApiPrefix}/`);
      const allowed = adminOnly ? (inAdminScope || inApiScope) : (inAppScope || inAdminScope || inApiScope);
      if (!allowed) {
        throw new Error(
          `Plugin ${manifest.pluginId} attempted to register disallowed route "${normalized}". Allowed prefixes: ${allowedAppPrefix}, ${allowedAdminPrefix}, ${allowedApiPrefix}.`
        );
      }
      const routeKey = `${method}:${normalized}`;
      if (registeredRouteKeys.has(routeKey) || pendingRouteKeys.has(routeKey)) {
        throw new Error(`Duplicate plugin route registration: ${routeKey}`);
      }
      pendingRouteKeys.add(routeKey);
      pendingRoutes.push({ method, url: normalized, routeKey, handler });
    };

    const sdk: PluginSdkContext = {
      sdkVersion: '1.2',
      sdkFullVersion: CMS_PLUGIN_SDK_VERSION,
      hasCapability: (capability: string) =>
        new Set([
          'admin-routes',
          'menu-groups',
          'service-registry',
          'background-tasks',
          'dashboard-widgets',
          'dashboard-events',
          'echarts',
        ]).has(String(capability || '').trim().toLowerCase()),
      pluginId: manifest.pluginId,
      version: manifest.version,
      adminBasePath: allowedAdminPrefix,
      db: () => ctx.dbManager.get(),
      logger: ctx.logger,
      audit: ctx.audit,
      table: (shortName: string) => {
        const clean = shortName.replace(/[^a-z0-9_]/gi, '').toLowerCase().slice(0, 28);
        return ctx.dbManager.get().table(`plg_${safeTablePrefix}_${clean}`);
      },
      requireAuth: (req, reply) => requireAuth(req, reply, ctx),
      requireCsrf: (req, token) => requireValidCsrf(req, token),
      resolveTenant: (req) => resolveActiveTenant(req, ctx),
      hasPermission: async (req, permissionCode) => {
        if (!req.cmsSession) return false;
        const { activeTenant } = await resolveActiveTenant(req, ctx);
        return await hasPluginPermission(ctx.dbManager.get(), {
          role: req.cmsSession.role,
          tenantId: activeTenant.tenant_id,
          pluginId: manifest.pluginId,
          permissionCode,
        });
      },
      hasPluginPermission: async (req, permissionCode) => {
        if (!req.cmsSession) return false;
        const { activeTenant } = await resolveActiveTenant(req, ctx);
        return await hasPluginPermission(ctx.dbManager.get(), {
          role: req.cmsSession.role,
          tenantId: activeTenant.tenant_id,
          pluginId: manifest.pluginId,
          permissionCode,
        });
      },
      registerService: (name, version, implementation, description) =>
        globalPluginServiceRegistry.register({
          ownerPluginId: manifest.pluginId,
          name,
          version,
          implementation,
          description,
        }),
      getService: (name, requiredVersionRange) =>
        globalPluginServiceRegistry.get(name, requiredVersionRange),
      hasService: (name, requiredVersionRange) =>
        globalPluginServiceRegistry.has(name, requiredVersionRange),
      dashboard: {
        registerWidget: (widget) =>
          globalDashboardWidgetRegistry.register({
            ownerPluginId: manifest.pluginId,
            ownerName: manifest.name || manifest.pluginId,
            widget,
          }),
        invalidateWidget: (widgetId) =>
          globalDashboardWidgetRegistry.invalidateCache(
            manifest.pluginId,
            widgetId ? (widgetId.includes('.') ? widgetId : `${manifest.pluginId}.${widgetId}`) : undefined
          ),
        listWidgets: () =>
          globalDashboardWidgetRegistry
            .list()
            .filter((w) => w.ownerPluginId === manifest.pluginId.toLowerCase()),
      },
      startBackgroundTask: (input) =>
        ctx.backgroundTasks.startTask({
          ...input,
          category: input.category || `plugin:${manifest.pluginId}`,
          type: input.type.startsWith(`${manifest.pluginId}.`)
            ? input.type
            : `${manifest.pluginId}.${input.type}`,
        }),
      getBackgroundTask: (taskId) => {
        const rec = ctx.backgroundTasks.get(taskId);
        if (!rec || !rec.type.startsWith(`${manifest.pluginId}.`)) return null;
        return rec;
      },
      listBackgroundTasks: (limit = 20) =>
        ctx.backgroundTasks
          .list(80)
          .filter((t) => t.type.startsWith(`${manifest.pluginId}.`))
          .slice(0, limit),
      requirePermission: async (req, reply, permissionCode) => {
        if (!requireAuth(req, reply, ctx)) return false;
        const { activeTenant } = await resolveActiveTenant(req, ctx);
        const ok = await hasPluginPermission(ctx.dbManager.get(), {
          role: req.cmsSession!.role,
          tenantId: activeTenant.tenant_id,
          pluginId: manifest.pluginId,
          permissionCode,
        });
        if (!ok) {
          void reply.code(403).send({
            error: `Forbidden: missing plugin permission "${permissionCode}" for "${manifest.pluginId}".`,
          });
          return false;
        }
        return true;
      },
      onCleanup: (fn) => {
        cleanupCallbacks.push({ pluginId: manifest.pluginId, fn });
      },
      registerRoute: (method, routePath, handler) => queuePluginRoute(method, routePath, handler, false),
      registerAdminRoute: (method, routePath, handler) => queuePluginRoute(method, routePath, handler, true),
      registerMenu: (menu) => {
        menus.push({
          pluginId: manifest.pluginId,
          label: menu.label,
          path: menu.path,
          scope: menu.scope || 'tenant_admin',
          ...(menu.activeNav ? { activeNav: menu.activeNav } : {}),
          ...(menu.icon ? { icon: menu.icon } : {}),
          ...(typeof menu.order === 'number' ? { order: menu.order } : {}),
          ...(menu.permission ? { permission: menu.permission } : {}),
        });
      },
      registerMenuGroup: (group) => {
        const items = (group.items || [])
          .map((item) => ({
            pluginId: manifest.pluginId,
            label: item.label,
            path: item.path,
            scope: item.scope || group.scope || 'tenant_admin',
            ...(item.activeNav ? { activeNav: item.activeNav } : {}),
            ...(item.icon ? { icon: item.icon } : {}),
            ...(typeof item.order === 'number' ? { order: item.order } : {}),
            ...(item.permission ? { permission: item.permission } : {}),
          }))
          .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.label.localeCompare(b.label));
        menuGroups.push({
          pluginId: manifest.pluginId,
          id: group.id || manifest.pluginId,
          label: group.label || manifest.name,
          ...(group.icon ? { icon: group.icon } : {}),
          order: typeof group.order === 'number' ? group.order : 100,
          scope: group.scope || 'tenant_admin',
          ...(group.routePrefix ? { routePrefix: group.routePrefix } : {}),
          defaultExpanded: Boolean(group.defaultExpanded),
          items,
        });
      },
      renderPage: (reply, title, bodyHtml) => {
        const safeTitle = escapeHtml(title);
        const safeVer = escapeHtml(manifest.version);
        const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle} · BasketHunt Plugin</title><style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;background:#f8fafc;color:#0f172a}.top{background:#111318;color:#fff;padding:12px 20px;display:flex;justify-content:space-between;align-items:center}.top a{color:#ff8a21;text-decoration:none;font-size:13px;font-weight:600}.badge{background:rgba(255,107,0,.18);color:#ff9b52;border:1px solid rgba(255,107,0,.4);padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}.wrap{max-width:960px;margin:24px auto;padding:0 20px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin-bottom:16px}table{width:100%;border-collapse:collapse}th,td{padding:8px 10px;border-bottom:1px solid #e2e8f0;text-align:left;font-size:13px}input,button{font-size:13px;padding:7px 10px;border-radius:6px;border:1px solid #cbd5e1}button.pri{background:#ff6b00;color:#fff;border-color:#ff6b00;cursor:pointer}button.dng{background:#ef4444;color:#fff;border-color:#ef4444;cursor:pointer}</style></head><body><div class="top"><div><strong>${safeTitle}</strong> <span class="badge">v${safeVer}</span></div><div><a href="/super-admin/plugins">← Plugin Center</a></div></div><div class="wrap">${bodyHtml}</div></body></html>`;
        return reply.type('text/html; charset=utf-8').send(page);
      },
      renderAdminView: async (req, reply, options) => {
        const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
        return reply.view('enterprise/plugin-host.njk', {
          ...enterprise,
          session: req.cmsSession,
          title: options.title,
          topbarTitle: options.topbarTitle || options.title,
          activeNav: options.activeNav || `plugin-${manifest.pluginId}`,
          heading: options.heading || '',
          breadcrumbs: options.breadcrumbs || [],
          bodyHtml: options.bodyHtml,
        });
      },
    };

    const modUrl = `${pathToFileURL(entryPath).href}?v=${encodeURIComponent(manifest.version)}&t=${Date.now()}`;
    const mod = (await import(modUrl)) as {
      register?: (ctx: PluginSdkContext) => Promise<void> | void;
      healthCheck?: (ctx: PluginSdkContext) => Promise<void> | void;
      default?: {
        register?: (ctx: PluginSdkContext) => Promise<void> | void;
        healthCheck?: (ctx: PluginSdkContext) => Promise<void> | void;
      };
    };
    const registerFn = mod.register || mod.default?.register;
    if (typeof registerFn !== 'function') {
      return await fail(`Entry point ${manifest.entryPoint} must export register(sdk)`, manifest.name);
    }

    await withTimeout(Promise.resolve(registerFn(sdk)), initTimeoutMs, `Plugin ${manifest.pluginId} register()`);

    // Optional post-activation health verification hook (Package D)
    const healthFn = mod.healthCheck || mod.default?.healthCheck;
    if (typeof healthFn === 'function') {
      await withTimeout(Promise.resolve(healthFn(sdk)), initTimeoutMs, `Plugin ${manifest.pluginId} healthCheck()`);
    }

    // Commit buffered routes ONLY after BOTH register() AND healthCheck() succeeded
    // so a failing upgrade never leaves half-registered routes blocking auto-rollback!
    for (const pr of pendingRoutes) {
      registeredRouteKeys.add(pr.routeKey);
      app.route({
        method: pr.method,
        url: pr.url,
        handler: async (req, reply) => {
          const currentPtr = pkgService.getPluginPointer(manifest.pluginId);
          if (!currentPtr || currentPtr.status !== 'active') {
            return reply.code(403).send({ error: `Plugin "${manifest.pluginId}" is currently inactive or disabled.` });
          }
          if (req.cmsSession && req.cmsSession.role !== 'super_admin') {
            const { activeTenant } = await resolveActiveTenant(req, ctx);
            const enabled = await isPluginEnabledForTenant(ctx.dbManager.get(), activeTenant.tenant_id, manifest.pluginId);
            if (!enabled) {
              return reply.code(403).send({ error: `Plugin "${manifest.pluginId}" is not enabled for this tenant.` });
            }
          }
          return await pr.handler(req, reply);
        },
      });
    }

    // Verification succeeded — clear pendingVerification flag & mark upgrade journal completed
    if (ptr.pendingVerification) {
      const { atomicWriteJson } = await import('../utilities/fs-safe.js');
      atomicWriteJson(
        path.join(pluginRoot, 'current.json'),
        { ...ptr, pendingVerification: false, lastError: null, activatedAt: new Date().toISOString() },
        0o640
      );
      const journal = pkgService.readUpgradeJournal(ptr.pluginId);
      if (journal && journal.toVersion === manifest.version) {
        pkgService.writeUpgradeJournal({
          ...journal,
          stage: 'completed',
          tableSnapshots: [],
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        });
      }
    }

    if (menus.length === 0 && menuGroups.length === 0 && manifest.menus.length > 0) {
      for (const m of manifest.menus) {
        menus.push({
          pluginId: manifest.pluginId,
          label: m.label,
          path: m.path,
          scope: m.scope,
          ...(m.activeNav ? { activeNav: m.activeNav } : {}),
          ...(m.icon ? { icon: m.icon } : {}),
          ...(typeof m.order === 'number' ? { order: m.order } : {}),
          ...(m.permission ? { permission: m.permission } : {}),
        });
      }
    }

    const initDurationMs = Date.now() - startedAt;
    ctx.logger.info('plugins', `Loaded compiled plugin ${manifest.pluginId} v${manifest.version} (${menuGroups.length} group(s), ${menus.length} menu(s), ${initDurationMs}ms)`);
    return {
      pluginId: manifest.pluginId,
      name: manifest.name,
      version: manifest.version,
      publisherId: verification.publisherId || ptr.publisherId,
      keyId: verification.keyId || ptr.keyId,
      status: 'active',
      loadedAt: new Date().toISOString(),
      initDurationMs,
      menus,
      menuGroups,
    };
  } catch (err) {
    return await fail(err instanceof Error ? err.message : String(err));
  }
}
