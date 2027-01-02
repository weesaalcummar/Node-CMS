# BasketHunt Enterprise CMS — Plugin SDK v1.2.0 Reference

**CMS Version:** `v2.2.0`  
**Plugin SDK Version:** `1.2.0`  
**Backward Compatibility:** Fully compatible with SDK `1.0` and `1.1` plugins.

## New in SDK v1.2.0 — Modular Dashboard Widgets (`sdk.dashboard`)

```ts
sdk.dashboard.registerWidget({
  id: 'product-summary',
  title: 'Product Summary',
  description: 'Total and published products in this organization.',
  category: 'Products',
  type: 'metric', // metric | multi_metric | line_chart | bar_chart | donut_chart | table | activity | alerts | progress | quick_actions
  icon: 'layers',
  permission: 'my-plugin:read',
  defaultEnabled: true,
  defaultSize: 'small', // small | medium | large | full
  order: 100,
  refreshInterval: 300, // 0 = manual only, else 30..3600s
  cacheTTL: 120, // 0..3600s
  deepLink: '/admin/my-plugin/products', // relative /admin or /app/ path only
  provider: async (ctx) => ({
    value: 25000,
    label: 'Total Products',
    sublabel: ctx.organizationName,
    trend: '+4.2%',
    trendDirection: 'up',
  }),
});
```

### Methods on `sdk.dashboard`
- `registerWidget(widget)` — Registers a namespaced widget (`<pluginId>.<widgetId>`). Automatically removed on plugin disable, rollback, uninstall, or reload.
- `invalidateWidget(widgetId?)` — Event-driven cache invalidation for a single widget or all widgets owned by the calling plugin.
- `listWidgets()` — Lists widgets registered by the calling plugin.

### Guarantees
- CMS shell renders **immediately** without waiting for plugin providers.
- Batched async loading with **max 4 concurrent providers**, **3s per-provider timeout** (`AbortSignal`), **64 KB payload cap**, and **strict XSS-safe JSON sanitization** (no arbitrary HTML/JS/SQL).
- Permissions and tenant isolation are enforced on every request, including cached responses.
