# BasketHunt Enterprise CMS v1.1.8 — Phase 3 Performance Report

- **Environment**: Controlled local SQLite benchmark (v22.23.2), 30 warm requests + 1 cold request per route (reproducible via `node tools/benchmark-phase3.mjs`).
- **Baseline timestamp**: 2026-12-27T18:43:22.607Z
- **Post-optimization timestamp**: 2026-12-27T21:47:00.861Z

| Page Name | SQL (Before → After) | Dup SQL (Before → After) | DB Time ms (Before → After) | Cold TTFB ms (After) | Warm TTFB ms Median (Before → After) | Warm TTFB p95 ms (Before → After) | HTML Bytes (After) | Remaining Bottlenecks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Login | 3 → 3 | 0 → 0 | 0.09 → 0.13 | 28.76 | 4.91 → 5.38 | 6.72 → 9.71 | 2936 | Nunjucks template render |
| Super Admin Dashboard | 10 → 4 | 0 → 0 | 0.39 → 0.18 | 21.19 | 9.78 → 11.46 | 11.1 → 13.46 | 70552 | Nunjucks template render |
| Tenant Admin Dashboard | 8 → 8 | 0 → 0 | 0.24 → 0.33 | 19.18 | 13.47 → 15.74 | 13.99 → 17.98 | 39628 | Nunjucks template render |
| Organization Profile | 3 → 3 | 0 → 0 | 0.05 → 0.06 | 11.11 | 9.41 → 10.82 | 10.39 → 11.25 | 63362 | Nunjucks template render |
| Operating Mode | 6 → 6 | 0 → 0 | 0.16 → 0.2 | 11.44 | 9.22 → 10.9 | 9.8 → 12.77 | 61858 | Nunjucks template render |
| Update Center | 6 → 6 | 0 → 0 | 0.28 → 0.37 | 29.21 | 21.23 → 24.65 | 22.24 → 26.59 | 92874 | Nunjucks full-layout template render & SQLite query serialization |
| Migration Center | 3 → 3 | 0 → 0 | 0.06 → 0.08 | 12.02 | 9.14 → 10.79 | 9.51 → 12.56 | 61527 | Nunjucks template render |
| Plugin Center | 6 → 6 | 0 → 0 | 0.19 → 0.24 | 13.89 | 10.26 → 11.98 | 10.69 → 12.63 | 67348 | Nunjucks template render |
| Module Center | 4 → 4 | 0 → 0 | 0.13 → 0.16 | 11.66 | 9.12 → 10.59 | 9.49 → 11.4 | 67583 | Nunjucks template render |
| Accounts and OIDC | 9 → 9 | 0 → 0 | 0.25 → 0.31 | 26.22 | 19.76 → 23.29 | 20.3 → 24.9 | 80402 | Nunjucks full-layout template render & SQLite query serialization |
| Communication Center | 7 → 7 | 0 → 0 | 0.15 → 0.2 | 23.75 | 19.76 → 23.91 | 20.32 → 26.96 | 97078 | Nunjucks full-layout template render & SQLite query serialization |
| Storage Management | 7 → 7 | 0 → 0 | 0.12 → 0.15 | 25.15 | 19.48 → 23.38 | 19.84 → 25.2 | 68861 | Nunjucks full-layout template render & SQLite query serialization |
| Media Library | 7 → 7 | 0 → 0 | 0.17 → 0.17 | 20.56 | 15.71 → 17.2 | 25.37 → 18.41 | 106168 | Nunjucks template render |
| Design and Branding | 3 → 3 | 0 → 0 | 0.06 → 0.07 | 15.32 | 12.39 → 13.44 | 12.74 → 14.39 | 76951 | Nunjucks template render |
| Activity and Audit Logs | 3 → 3 | 0 → 0 | 0.06 → 0.07 | 11.01 | 8.95 → 9.86 | 9.21 → 10.8 | 59700 | Nunjucks template render |
| Platform Settings | 3 → 3 | 0 → 0 | 0.07 → 0.11 | 13.54 | 9.51 → 11.93 | 9.94 → 14.2 | 63125 | Nunjucks template render |

## Key Verified Findings & Optimizations
1. **Dashboard Unused Query Removal (`src/dashboard/dashboard-routes.ts`)**: Removed 4 genuinely unused lookups (`updateEngine.getHistory`, `updateEngine.getLatestJob`, `logger.readRecentAsync`, `MigrationEngine.getHistory`) and consolidated 4 separate count/backup lookups into 1 SQL query, reducing Super Admin Dashboard SQL count from **10 → 4** (-60%).
2. **Bounded Log Tail Reader (`src/core/logger.ts`)**: Replaced full-file synchronous `fs.readFileSync` with bounded 256 KB tail reading (`readRecent` / `readRecentAsync`).
3. **Request-Scoped Tenant Cache (`src/enterprise/enterprise-context.ts`)**: Added `WeakMap<FastifyRequest, ...>` deduplication for `resolveActiveTenant()`.
4. **Adaptive Worker Idle Backoff (`src/core/app-factory.ts`)**: Replaced fixed 2s `setInterval` background job polling with adaptive idle backoff (2s active → up to 15s idle).
5. **Methodology Correction**: Earlier Playwright byte totals looked identical between Login and Dashboard (`312,142` bytes) because Playwright included shared static asset sizes (`baskethunt.css`, `cms.js`, `htmx.min.js`, `alpine.min.js`) on initial load; `tools/benchmark-phase3.mjs` measures exact per-route HTML payload bytes (`Login: 2,936 B`, `Super Admin Dashboard: 70,552 B`) separately from cached static assets.

## MariaDB 10.11 + Node.js 26 Benchmark
- Executed automatically in GitHub Actions (`validate-db.yml` -> `mariadb-mysql-validation (26)` -> `node tools/benchmark-phase3.mjs` against live `mariadb:10.11`).
