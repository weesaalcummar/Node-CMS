# BasketHunt Enterprise CMS v2.2.0 — Plugin Developer Master Prompt

Use the exact prompt block below with any independent plugin developer (PIM, Inventory, POS, Commerce, Accounts, CRM, Payments, Shipping, Analytics, or future plugins).

```text
Target Platform: BasketHunt Enterprise CMS v2.2.0
Official Plugin SDK: v1.2.0 (backward compatible with v1.0 and v1.1)

AUTHORITATIVE SDK SURFACE (src/enterprise/plugin-runtime.ts):
- sdk.sdkVersion: '1.1' (CMS_PLUGIN_SDK_VERSION = '1.2.0')
- sdk.pluginId, sdk.version, sdk.adminBasePath ("/admin/{adminMount}")
- Database & Tenancy: sdk.db(), sdk.table(shortName), sdk.resolveTenant(req)
- Security: sdk.requireAuth(req, reply), sdk.requireCsrf(req, token),
  sdk.hasPermission(req, code), sdk.hasPluginPermission(req, code),
  sdk.requirePermission(req, reply, code)
- Routing: sdk.registerAdminRoute(method, '/admin/{mount}/*', handler),
  sdk.registerRoute(method, '/api/v1/plugins/{pluginId}/*', handler)
- Native Navigation: sdk.registerMenuGroup({ id, label, icon, order, scope, routePrefix, items }),
  sdk.registerMenu({ label, path, scope, activeNav, icon, order, permission })
  * CMS enforces a single-open centralized sidebar accordion. Application Admin is always last.
  * Never build custom headers, sidebars, HTML wrappers, or duplicate Alpine/HTMX bundles.
- Service Registry: sdk.registerService(name, semver, impl, description?),
  sdk.getService(name, range?), sdk.hasService(name, range?)
- Background Tasks: sdk.startBackgroundTask(input), sdk.getBackgroundTask(taskId),
  sdk.listBackgroundTasks(limit?)
- Dashboard Widgets (NEW in SDK v1.2.0):
  sdk.dashboard.registerWidget({
    id, title, description?, category?, type, alternativeTypes?, icon?,
    permission?, defaultEnabled?, defaultSize?, minSize?, maxSize?,
    supportedSizes?, order?, refreshInterval?, cacheTTL?, settingsSchema?,
    supportedFilters?, eventSubscriptions?, exportCapabilities?, emptyState?,
    deepLink?, contractVersion?, allowChartSwitch?,
    provider: async (ctx) => ({ ... })
  })
  sdk.dashboard.invalidateWidget(widgetId?)
  sdk.dashboard.listWidgets()
  * Supported 36 types: metric, multi_metric, line_chart, area_chart, bar_chart,
    pie_chart, donut_chart, combo_chart, funnel_chart, gauge_chart, radar_chart,
    scatter_chart, heatmap_chart, treemap_chart, sunburst_chart, waterfall_chart,
    histogram_chart, boxplot_chart, sankey_chart, candlestick_chart, map_chart,
    graph_chart, rose_chart, pictorial_chart, table, data_grid, pivot_table,
    ranked_list, kanban_board, calendar_view, timeline_view, comparison_matrix,
    progress, goal_tracking, alerts, quick_actions.
  * Return ONLY plain serializable JSON (max 128 KB, no HTML/JS/SQL, relative /admin or /app/ deepLinks only).
  * Respect ctx.signal (AbortSignal), complete well within 3000ms, scope every query strictly by ctx.tenantId.
  * NEVER expose system logs, audit logs, stack traces, or raw API payloads in dashboard widgets.

REQUIREMENTS:
1. Preserve all existing database tables, migrations, permissions, and records (idempotent migrations).
2. Guard optional SDK calls (sdk.dashboard?.registerWidget) if supporting CMS v2.1.x alongside v2.2.0.
3. Package one compiled ESM ZIP with plugin.json at root, dist/index.js, checksums.json (optional signature.json).
4. Zero npm install, compilation, or terminal commands on customer hosting servers.
5. Verify installation, upgrade, disable/reactivate, RBAC, tenant isolation, and responsive Chromium layouts.
```
