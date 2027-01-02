# Plugin Developer Notice — BasketHunt Enterprise CMS v2.2.0 (SDK v1.2.0)

**Effective CMS Version:** `v2.2.0`  
**Official Plugin SDK:** `v1.2.0`  
**Compatibility:** All existing SDK `1.0` and `1.1` plugins continue working with **zero changes required**.

## What Changed in CMS v2.2.0
1. **Centralized Sidebar Accordion (Automatic — No Plugin Action Needed):**
   - Maximum **one** sidebar group is expanded at any time across Admin Center and Super Admin.
   - `/admin` (Dashboard) and `/admin/dashboard/settings` start with all groups collapsed.
   - `defaultExpanded` on `registerMenuGroup()` no longer forces multiple groups open simultaneously.
2. **New Admin Center Default Landing (`/admin`):**
   - `/admin` now serves the native modular **Dashboard** instead of redirecting to `/admin/users`.
   - `/admin/users` remains unchanged for Users & Roles management.
3. **Official Dashboard Widget API (`sdk.dashboard`):**
   - Plugins can register dashboard widgets across 10 standardized types: `metric`, `multi_metric`, `line_chart`, `bar_chart`, `donut_chart`, `table`, `activity`, `alerts`, `progress`, `quick_actions`.
   - CMS owns layout, settings persistence, caching, concurrency caps (`4`), timeouts (`3s`), and XSS-safe rendering.
   - Plugins own business calculations, permissions, and data providers.

## Minimal Example
```js
export async function register(sdk) {
  if (sdk.dashboard?.registerWidget) {
    sdk.dashboard.registerWidget({
      id: 'summary',
      title: 'My Plugin Summary',
      category: 'Operations',
      type: 'metric',
      permission: 'my-plugin:read',
      defaultSize: 'small',
      refreshInterval: 300,
      cacheTTL: 120,
      deepLink: '/admin/my-plugin',
      provider: async (ctx) => ({
        value: 42,
        label: 'Active Items',
        sublabel: ctx.organizationName,
      }),
    });
  }
}
```

## Integration Acceptance Checklist
- [ ] Guard `sdk.dashboard` registration so your plugin stays compatible with CMS v2.1.x if needed.
- [ ] Always scope queries strictly by `ctx.tenantId`.
- [ ] Respect `ctx.signal` (`AbortSignal`) for long-running queries and complete well within `3000ms`.
- [ ] Return only plain serializable JSON matching the widget type schema (no HTML, `<script>`, or external URLs).
- [ ] Call `sdk.dashboard.invalidateWidget('summary')` after mutations that affect displayed metrics.
- [ ] Declare explicit `permission` on widgets exposing sensitive business metrics.

## Documentation Links
- `docs/PLUGIN-SDK-v1.2.md`
- `docs/PLUGIN-SDK-v1.1.md`
- `docs/PLUGIN-SERVICE-REGISTRY.md`
- `docs/PLUGIN-UI-COMPONENTS.md`
