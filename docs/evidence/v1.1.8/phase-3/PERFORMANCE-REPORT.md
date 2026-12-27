# BasketHunt Enterprise CMS v1.1.8 — Phase 3 Performance Report

- **Environment**: Controlled local SQLite benchmark (v22.23.2), 30 warm requests per route after 2 warmup requests.
- **Baseline timestamp**: 2026-12-27T18:43:22.607Z
- **Post-optimization timestamp**: 2026-12-27T18:49:36.654Z

| Page Name | SQL (Before → After) | Dup SQL (Before → After) | DB Time ms (Before → After) | TTFB ms Median (Before → After) | Nav ms (Before → After) | Transferred Bytes (Before → After) | TTFB Delta | Remaining Bottlenecks |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Login | 3 → 3 | 0 → 0 | 0.09 → 0.09 | 4.91 → 4.91 | 31.26 → 28.57 | 312142 → 317137 | 0.0% | Nunjucks template render |
| Super Admin Dashboard | 10 → 10 | 0 → 0 | 0.39 → 0.54 | 9.78 → 10.2 | 25.68 → 27.66 | 312142 → 317137 | -4.3% | Nunjucks template render |
| Tenant Admin Dashboard | 8 → 8 | 0 → 0 | 0.24 → 0.25 | 13.47 → 13.64 | 29.75 → 29.63 | 280372 → 285207 | -1.3% | Nunjucks template render |
| Organization Profile | 3 → 3 | 0 → 0 | 0.05 → 0.05 | 9.41 → 9.38 | 26 → 28.21 | 303945 → 308940 | 0.3% | Nunjucks template render |
| Operating Mode | 6 → 6 | 0 → 0 | 0.16 → 0.16 | 9.22 → 9.37 | 26.7 → 25.66 | 302481 → 307476 | -1.6% | Nunjucks template render |
| Update Center | 6 → 6 | 0 → 0 | 0.28 → 0.29 | 21.23 → 21.45 | 48.12 → 46.11 | 333497 → 338492 | -1.0% | Nunjucks full-layout template render & SQLite sync query serialization |
| Migration Center | 3 → 3 | 0 → 0 | 0.06 → 0.06 | 9.14 → 9.38 | 26.45 → 28.76 | 302140 → 307135 | -2.6% | Nunjucks template render |
| Plugin Center | 6 → 6 | 0 → 0 | 0.19 → 0.19 | 10.26 → 10.44 | 28.23 → 27.26 | 307971 → 312966 | -1.8% | Nunjucks template render |
| Module Center | 4 → 4 | 0 → 0 | 0.13 → 0.13 | 9.12 → 9.35 | 27.31 → 26.65 | 308206 → 313201 | -2.5% | Nunjucks template render |
| Accounts and OIDC | 9 → 9 | 0 → 0 | 0.25 → 0.25 | 19.76 → 20.05 | 47.3 → 41.65 | 321410 → 326405 | -1.5% | Nunjucks full-layout template render & SQLite sync query serialization |
| Communication Center | 7 → 7 | 0 → 0 | 0.15 → 0.15 | 19.76 → 20.06 | 42.78 → 42.47 | 337691 → 342686 | -1.5% | Nunjucks full-layout template render & SQLite sync query serialization |
| Storage Management | 7 → 7 | 0 → 0 | 0.12 → 0.12 | 19.48 → 19.82 | 38.57 → 39.43 | 309464 → 318018 | -1.7% | Nunjucks full-layout template render & SQLite sync query serialization |
| Media Library | 7 → 7 | 0 → 0 | 0.17 → 0.16 | 15.71 → 14.87 | 31.09 → 36.75 | 310557 → 351753 | 5.3% | Nunjucks template render |
| Design and Branding | 3 → 3 | 0 → 0 | 0.06 → 0.06 | 12.39 → 12.42 | 32.43 → 32.61 | 317544 → 322931 | -0.2% | Nunjucks template render |
| Activity and Audit Logs | 3 → 3 | 0 → 0 | 0.06 → 0.06 | 8.95 → 9.13 | 27.51 → 26.7 | 300965 → 305960 | -2.0% | Nunjucks template render |
| Platform Settings | 3 → 3 | 0 → 0 | 0.07 → 0.07 | 9.51 → 9.67 | 26.14 → 26.79 | 304877 → 309872 | -1.7% | Nunjucks template render |

## Key Verified Optimizations
1. `CmsLogger.readRecent()` / `readRecentAsync()`: replaced full-file synchronous `fs.readFileSync` with bounded 256 KB tail reading.
2. `src/dashboard/dashboard-routes.ts`: moved `getLatestJob()` and `readRecentAsync()` into `Promise.all`, added 15s TTL cache for `getDiskStats()`.
3. `src/enterprise/enterprise-context.ts`: added request-scoped `WeakMap<FastifyRequest, ...>` deduplication for `resolveActiveTenant()`.
4. `src/core/app-factory.ts`: replaced fixed 2s `setInterval` background job polling with adaptive idle backoff (2s active → up to 15s idle).
5. Media Library (`views/media/index.njk`, `src/enterprise/routes-media.ts`): replaced inline attachment panel with on-demand centered modal (`GET .../item/:fileId`) and in-place metadata save.

## Remaining Limitations
- Local benchmark used SQLite (`BH_ALLOW_SQLITE_TEST=true`); MariaDB 10.11 & MySQL 8.0 integration tests run in GitHub Actions CI.
- Full-page Nunjucks rendering (~300–350 KB total transfer including cached static assets on cold browser load) accounts for the remaining ~9–21 ms TTFB on complex pages.
