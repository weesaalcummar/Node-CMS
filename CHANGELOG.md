# BasketHunt Enterprise CMS — Changelog

## v2.2.0 (2027-01-02) — Centralized Sidebar Accordion, Modular Admin Dashboard & Plugin SDK v1.2.0
- **Centralized Sidebar Accordion:** Removed hardcoded `is-expanded` / `open` classes, `defaultExpanded` overrides, and cross-group `|| openGroup === 'tenant' || openGroup === 'apps'` conditions in `views/layouts/admin.njk`. Added strict single-group server/client sync in `public/assets/js/cms.js` with `aria-controls` / `aria-expanded`, dynamic `routePrefix` matching, and all groups collapsed on `/admin` and `/admin/dashboard/settings`.
- **Admin Center Default Dashboard (`/admin`):** Replaced `/admin` → `/admin/users` redirect with dedicated modular Dashboard (`GET /admin`) and Dashboard Settings (`GET / POST /admin/dashboard/settings`, `POST /admin/dashboard/settings/reset`). Updated login, panel-switch, brand logo, and fallback redirects to land on `/admin`.
- **Plugin SDK v1.2.0 (`sdk.dashboard`):** Added `src/enterprise/dashboard-widget-registry.ts` supporting 10 standardized XSS-safe widget types (`metric`, `multi_metric`, `line_chart`, `bar_chart`, `donut_chart`, `table`, `activity`, `alerts`, `progress`, `quick_actions`), TTL cache, request deduplication, max-4 concurrency semaphore, 3s timeout with `AbortSignal`, 64 KB response cap, safe deep-link validation, and automatic cleanup on plugin disable/reload/uninstall.
- **Database Migration (`0014_dashboard_widget_preferences`):** Added `dashboard_org_settings` and `dashboard_user_preferences` tables for MariaDB, MySQL, and SQLite.
- **Documentation:** Added `docs/PLUGIN-SDK-v1.2.md`, `docs/PLUGIN-DEVELOPER-NOTICE-v2.2.0.md`, and `docs/releases/2.2.0.json`.

## v2.1.1 (2027-01-02) — Non-Blocking UI & Background Task Processing
- Shared persistent `BackgroundTaskService`, REST API (`/api/v1/tasks/*`), topbar activity indicator, non-blocking `202 Accepted` Update Center actions, and SDK background task helpers.
