# BasketHunt Enterprise CMS v1.1.9 — Performance Baseline Report

**Date:** 2026-12-30  
**Revision:** `feat/ui-refinement-v1.1.8` @ `95b0b0b`  
**Local Runtime:** Node.js `v24.24.0`, SQLite (`node:sqlite`), 30 warm requests per route + 1 cold request.  
**Note on MariaDB 10.11 + Node.js 26:** No local MariaDB daemon is running in this environment (`mariadb` client `13.1.2` is installed); Node.js 26 + MariaDB 10.11 benchmark execution is verified in GitHub Actions PR #4 (`mariadb-mysql-validation (26)` — green, `validate-db.yml`). In Phase 2 we will benchmark before/after on both local SQLite and CI MariaDB 10.11 + Node.js 26.

---

## 1. Standard Benchmark (`tools/benchmark-phase3.mjs` — SQLite, Node v24.24.0, 30 warm reqs/route)

| Route | Status | SQL | DupSQL | DB (ms) | Cold (ms) | TTFB Med (ms) | TTFB p95 (ms) | HTML Bytes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Login | 200 | 3 | 0 | 0.09 | 32.62 | 3.78 | 5.85 | 2,936 |
| Super Admin Dashboard | 200 | 4 | 0 | 0.14 | 16.77 | 8.64 | 10.55 | 70,552 |
| Tenant Admin Dashboard | 200 | 8 | 0 | 0.31 | 14.81 | 12.08 | 14.07 | 39,628 |
| Organization Profile | 200 | 3 | 0 | 0.05 | 8.51 | 7.64 | 8.43 | 63,362 |
| Operating Mode | 200 | 6 | 0 | 0.16 | 9.13 | 7.80 | 15.04 | 61,858 |
| Update Center | 200 | 6 | 0 | 0.31 | 25.72 | 20.20 | 22.76 | 92,874 |
| Migration Center | 200 | 3 | 0 | 0.06 | 8.14 | 7.63 | 9.97 | 61,527 |
| Plugin Center | 200 | 6 | 0 | 0.21 | 9.55 | 8.94 | 9.78 | 67,348 |
| Module Center | 200 | 4 | 0 | 0.12 | 8.11 | 7.42 | 7.71 | 67,583 |
| Accounts and OIDC | 200 | 9 | 0 | 0.24 | 21.46 | 17.09 | 19.17 | 80,402 |
| Communication Center | 200 | 7 | 0 | 0.17 | 18.10 | 17.26 | 22.23 | 97,078 |
| Storage Management | 200 | 7 | 0 | 0.13 | 17.62 | 17.32 | 18.64 | 68,861 |
| Media Library | 200 | 7 | 0 | 0.15 | 16.44 | 13.77 | 15.11 | 106,168 |
| Design and Branding | 200 | 3 | 0 | 0.06 | 11.12 | 10.39 | 11.15 | 76,951 |
| Activity and Audit Logs | 200 | 3 | 0 | 0.06 | 7.84 | 7.40 | 8.15 | 59,700 |
| Platform Settings | 200 | 3 | 0 | 0.07 | 8.78 | 7.77 | 8.49 | 63,125 |

---

## 2. Deep Populated Benchmark (10 Tenants, 25 Admins, 300 Media, 10 Plugins — 30 warm reqs/route)

- **Cold `createCmsApp()` init:** `61.23 ms`
- **Warm `createCmsApp()` init:** `34.62 ms`
- **Idle SQL queries (2s window):** `0`
- **Memory (Empty install):** RSS `163.0 MB`, Heap Used `31.8 MB`
- **Memory (After populated seed + 480 requests):** RSS `347.5 MB`, Heap Used `57.0 MB` (+184.5 MB RSS jump warrants profiling sharp/SQLite/buffer retention in Phase 2)
- **Event-loop delay (10ms resolution):** mean `12.74 ms`, p99 `20.23 ms`

| Route | Status | SQL | DupSQL | DB (ms) | TTFB Med (ms) | TTFB p95 (ms) | Bytes | Cache-Control |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Asset: CSS (`/assets/css/baskethunt.css`) | 200 | 0 | 0 | 0.00 | 0.84 | 1.17 | 79,896 | `public, max-age=604800` |
| Login | 200 | 3 | 0 | 0.07 | 3.19 | 7.12 | 2,924 | `no-store, private` |
| Super Admin Dashboard | 200 | 4 | 0 | 0.13 | 8.08 | 9.48 | 75,482 | `no-store, private` |
| Tenants | 200 | 4 | 0 | 0.13 | 7.71 | 9.21 | 79,113 | `no-store, private` |
| Tenant Admin Users | 200 | 8 | 0 | 0.30 | 11.41 | 14.90 | 44,542 | `no-store, private` |
| Update Center | 200 | 6 | 0 | 0.28 | 18.35 | 22.60 | 97,804 | `no-store, private` |
| Plugin Center | 200 | 6 | 0 | 0.18 | 8.46 | 9.41 | 72,278 | `no-store, private` |
| Module Center | 200 | 4 | 0 | 0.12 | 7.42 | 8.05 | 72,513 | `no-store, private` |
| Media Library | 200 | 7 | 0 | 0.14 | 13.00 | 16.33 | 111,086 | `no-store, private` |
| Audit Logs | 200 | 3 | 0 | 0.06 | 7.30 | 7.76 | 64,630 | `no-store, private` |
| API: `/api/v1/health` | 200 | 1 | 0 | 0.01 | 0.19 | 0.28 | 781 | `no-store, private` |
| **Public: `/`** | 200 | **3** | **1** | 0.04 | 0.45 | 0.61 | 3,897 | `no-store, private` |
| `/livez` | 200 | 0 | 0 | 0.00 | 0.13 | 0.19 | 157 | `no-store, private` |

---

## 3. Verified Bottlenecks & Findings

| ID | Priority | Observation | Root Cause | Phase 2 Target |
|---|---|---|---|---|
| PERF-01 | P1 | **98.5% of Update Center latency (`18.35 ms` TTFB vs `0.28 ms` DB)** and ~96% of Accounts/Comms/Storage latency is non-DB | Full-layout Nunjucks template rendering + sync FS calls (`maintenance.isActive`, `BUILD-INFO.json` / `release-assets`, `avatar` `existsSync`) | Reduce warm simple-page TTFB & complex-page TTFB; eliminate sync FS on hot paths |
| PERF-02 | P2 | **Duplicate SQL on Public `/`** (`DupSQL = 1`) | `SELECT tenant_id FROM bh_tenants WHERE is_primary = 1 ORDER BY id ASC LIMIT 1` executes **twice** per `/` request | `DupSQL = 0` on all routes |
| PERF-03 | P2 | **Every authenticated admin page executes extra `bh_administrators` & `bh_tenants` queries** | `SessionService.validate()` already joins `bh_administrators`, then `buildEnterpriseViewDataInternal()` queries it again for avatar/MFA/OIDC fields | Consolidate into single query |
| PERF-04 | P2 | **Tenant Admin `/admin/users` runs 8 SQL queries** | `renderTenantSection()` unconditionally loads `themes`, `ip_policies`, `vpn_connections`, and `audit_logs` on every tab | Load only tab-relevant data (target ≤ 3–4 SQL) |
| PERF-05 | P2 | **RSS grew from `163 MB` → `347.5 MB` (+184.5 MB)** | Likely native allocations (`sharp` libvips or SQLite cache) + unbounded module-level `Map` caches | Profile & bound caches; lazy-load `sharp` only on image endpoints |
| PERF-06 | P2 | **`public/assets/aistudio/` adds `26 MB` of unused assets** | 20 reference screenshots + 1 PDF committed inside `public/assets/` | Move outside `public/` to reduce archive/copy/fingerprint overhead |
| PERF-07 | P3 | **Legacy `/assets/css/baskethunt.css` returns `max-age=604800` instead of `30d`** | `setHeaders` overrides `fastifyStatic` `maxAge: '30d'` (`app-factory.ts:279-289`) | Align cache headers |
| PERF-08 | P3 | **Nunjucks `noCache` defaults ON when `NODE_ENV` is unset** | `noCache: process.env.NODE_ENV !== 'production'` (`app-factory.ts:227-231`) | Cache templates unless `NODE_ENV === 'development'` |

*Note: All benchmarks already meet the v1.1.9 TTFB targets on SQLite (`< 100ms` simple, `< 200ms` complex), but MariaDB 10.11 network RTT will amplify the extra SQL queries (`Tenant Admin`, `Update Center`, `Accounts`, `Public /` duplicate query).*
