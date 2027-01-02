# CMS Plugin Architecture

CMS owns layouts, sidebar accordion, ECharts engine, caching, timeouts (3s), concurrency (4), RBAC, and migration runner. Plugins own business tables, services, permissions, routes, and widget data providers (`src/enterprise/plugin-runtime.ts`).
