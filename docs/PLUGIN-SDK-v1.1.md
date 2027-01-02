# BasketHunt Enterprise CMS — Plugin SDK v1.1 Reference

**Current CMS Version:** `v2.1.0`  
**Current Plugin SDK Version:** `1.1.0` (`sdkVersion: "1.1"`)  
**Backward Compatibility:** Compatible with SDK `1.0` plugins (no `sdkVersion` required in `plugin.json`).

---

## Exact `PluginSdkContext` Interface

```ts
export interface PluginSdkContext {
  readonly sdkVersion: '1.1';
  readonly pluginId: string;
  readonly version: string;
  readonly adminBasePath: string; // "/admin/{adminMount}" (or "/admin/{pluginId}")

  // Database & Tenancy
  readonly db: () => DatabaseAdapter;
  readonly table: (shortName: string) => string; // "bh_plg_<prefix>_<shortName>"
  readonly resolveTenant: (req: FastifyRequest) => Promise<ActiveTenantContext>;

  // Auth, CSRF & Permissions
  readonly requireAuth: (req: FastifyRequest, reply: FastifyReply) => boolean;
  readonly requireCsrf: (req: FastifyRequest, token: string) => void;
  readonly hasPermission: (req: FastifyRequest, permissionCode: string) => Promise<boolean>;
  readonly hasPluginPermission: (req: FastifyRequest, permissionCode: string) => Promise<boolean>;
  readonly requirePermission: (req: FastifyRequest, reply: FastifyReply, permissionCode: string) => Promise<boolean>;

  // Routing (strictly confined)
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

  // Native Admin Sidebar Navigation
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

  // Inter-Plugin Service Registry
  readonly registerService: <T>(
    name: string,
    version: string,
    implementation: T,
    description?: string
  ) => PluginServiceMetadata;
  readonly getService: <T = unknown>(name: string, requiredVersionRange?: string) => T | null;
  readonly hasService: (name: string, requiredVersionRange?: string) => boolean;

  // Shared Background Task System (added in CMS v2.1.1 — backward compatible)
  readonly startBackgroundTask: (input: StartBackgroundTaskInput) => { task: BackgroundTaskRecord; deduplicated: boolean };
  readonly getBackgroundTask: (taskId: string) => BackgroundTaskRecord | null;
  readonly listBackgroundTasks: (limit?: number) => BackgroundTaskRecord[];

  // Rendering
  readonly renderAdminView: (
    req: FastifyRequest,
    reply: FastifyReply,
    options: {
      title: string;
      topbarTitle?: string;
      activeNav?: string;
      heading?: string;
      breadcrumbs?: Array<{ label: string; href?: string }>;
      bodyHtml: string;
    }
  ) => Promise<FastifyReply>;
  readonly renderPage: (reply: FastifyReply, title: string, bodyHtml: string) => FastifyReply;

  // Logging, Audit & Lifecycle
  readonly logger: Logger;
  readonly audit: AuditService;
  readonly onCleanup: (fn: () => Promise<void> | void) => void;
}
```

## Reserved Core `/admin/*` Mounts
Plugins may **never** claim these `adminMount` values or route prefixes:
`users`, `branding`, `ip-security`, `audit`, `settings`, `login`, `logout`, `profile`, `api`, `plugins`, `updates`, `migrations`, `tenants`, `modules`, `themes`, `security`, `media`, `storage`, `webhooks`.

## Optional Lifecycle Exports (`dist/index.js`)
```ts
export async function register(sdk: PluginSdkContext): Promise<void> { /* required */ }
export async function healthCheck(sdk: PluginSdkContext): Promise<void> { /* optional */ }
```
If `register()` or `healthCheck()` throws or times out, buffered routes are **never** committed, registered services are removed, and upgrades automatically roll back to the previous working release.
