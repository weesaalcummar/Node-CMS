# Phase 6.2 — Authentication Performance and Security Report

**Branch**: `feat/v1.1.9-phase5-6-final-integration`  
**CMS Version**: unchanged (note: working tree already contained unrelated uncommitted Phase 6.1 version/CSS/layout edits; those were left untouched and excluded from the Phase 6.2 commit)  
**Environment**: Node.js `v24.24.0`, `darwin/arm64` (10 CPU cores, 16 GiB RAM), SQLite & local MariaDB **`13.1.2-MariaDB`** (MySQL 8.0 not installed locally; tested in CI).

## Targets vs Measured Results

| Objective | Target | Measured After (Local) | Status |
| --- | --- | --- | --- |
| Auth server processing p95 | `< 500 ms` | **`20.33–21.77 ms`** (standard/admin), **`38.78–40.19 ms`** (MFA machine total) | **MET** |
| Login-to-interactive-dashboard p95 (real Playwright browser) | `< 1000 ms` | **`106.99 ms`** (Super Admin), **`101.15 ms`** (Tenant Admin) | **MET** |
| Password hashing work factor | Unchanged | `scrypt` `N=16384, r=8, p=1, keylen=64` (100% preserved) | **MET** |
| Account enumeration timing parity | Equalized | SQLite `19.78 ms` vs `19.40 ms`; MariaDB `19.89 ms` vs `19.26 ms` | **MET (FIXED)** |

> [!NOTE]
> The previously reported 2–3s login duration did not reproduce on local loopback (where baseline server auth was ~20ms). On remote production hosts (OpenLiteSpeed + remote MariaDB + external network), the exact bottlenecks identified below compound with DB RTT, event-loop stalls, external logo fetches, and `UV_THREADPOOL_SIZE=4` scrypt queuing to produce multi-second logins.

## Bottlenecks Found (Task 1) & Fixes Implemented (Task 2)

1. **Blocking `crypto.scryptSync()` on every vault encrypt/decrypt (`src/enterprise/crypto-vault.ts`)**:
   - Froze the entire Node.js event loop for ~18 ms per call (~72 ms wasted per MFA login across cookie encrypt, GET decrypt, step-2 cookie decrypt, and TOTP secret decrypt).
   - **Fix**: Cached the derived 32-byte AES-256-GCM key keyed by `SHA-256(material)` (never caching plaintext secrets; immediately re-derives if `BH_VAULT_KEY` or `sessionSecret` rotates).
   - **Result**: `POST /login/mfa` dropped **`40.36 ms → 1.66 ms` (-95.9%)** on SQLite and **`40.96 ms → 2.27 ms` (-94.5%)** on MariaDB.
2. **Timing-based Account Enumeration (`src/auth/password.ts`, `src/auth/auth-routes.ts`)**:
   - Non-existent email returned in **`0.84 ms`** (SQLite) / **`1.15 ms`** (MariaDB) vs **`19.60 ms` / `20.31 ms`** for wrong password (**18–23x timing leak**).
   - **Fix**: Added `verifyDummyPassword()` running full `scrypt` (`N=16384, r=8, p=1`). Both paths now take ~19–20 ms.
3. **Sequential DB Round-Trips (`src/auth/auth-routes.ts`, `src/auth/rate-limiter.ts`)**:
   - Split `login_attempts` `OR` predicate (`type=index_merge / sort_union` in MariaDB `EXPLAIN`) into two parallel indexed queries (`type=ref` on `idx_login_attempts_lookup` and `type=range` on `idx_login_attempts_ip_time`). Also eliminates false cross-user+IP combined lockouts while preserving strict per-email and per-IP lockouts.
   - Parallelized independent DB writes (`sessions.create`, `last_login_at` update, `audit.log`; `rateLimiter.record` insert/delete; `POST /logout` revoke/audit; failed login record/audit/branding) via `Promise.all` — all strictly awaited before returning responses (100% audit durability).
4. **Uncached Login Page Queries (`src/enterprise/oidc-service.ts`, `src/enterprise/enterprise-context.ts`)**:
   - Added 10s bounded TTL cache for non-secret `OidcBannerState` (invalidated on every `detachable_modules` update), `primary_tenant_id`, and branding slot `fs.existsSync` flags (invalidated by `invalidateBrandingCache()`).
   - **Result**: Warm `GET /login` dropped from **2 DB queries → 0 DB queries** (`0.97 ms → 0.49 ms` MariaDB).
5. **Duplicate Per-Request Queries (`src/auth/session.ts`, `src/enterprise/enterprise-context.ts`, `src/enterprise/routes-tenant.ts`)**:
   - Extended `SessionService.validate()`'s existing PK JOIN to return fresh admin profile columns (`avatar_ref`, `avatar_file_id`, `mfa_enabled`, `oidc_provider`, `directory_apps_json`, `updated_at`) with graceful legacy fallback — eliminating 1 duplicate `administrators` query on every authenticated page load.
   - Reused `enterprise.authorizedTenants` (already loaded live from DB on the same request) instead of re-executing `assertTenantAccess()` in `routes-tenant.ts`.
   - **Result**: `/admin/users` dropped **6 → 4 DB queries (-33%)**; `/super-admin` dropped **11 → 10 (first)** and **7 → 6 (warm)** on MariaDB.
6. **Identified UI / Hosting Recommendations (Documented, Not Altered Here)**:
   - `views/layouts/base.njk` runs `window.__bhPreloaderStart()` on initial SSR authenticated loads (hides content behind a skeleton and starts a 150 ms spinner timer until `DOMContentLoaded`). Left untouched to avoid mixing with Phase 6.1's uncommitted `viewport-fit=cover` edit in `base.njk`; recommended to trigger skeleton only on in-app link/HTMX navigation.
   - External default logo `https://images.baskethunt.com/web-logo.png` can stall browser `load` on cold cache or slow/blocked egress; hosting it locally or using the existing bundled wordmark removes that external dependency.
   - `UV_THREADPOOL_SIZE=8` reduced concurrent login latency at `c=12` (**`69.26 → 49.97 ms`, -27.9%**) and `c=20` (**`102.74 → 71.77 ms`, -30.1%**) on MariaDB `13.1.2`, with peak RSS increasing `277.6 → 348.3 MB`.

## Before vs After — External HTTP Benchmarks (`node app.cjs`, 0% Error Rate)

### MariaDB `13.1.2-MariaDB`
| Scenario | Before auth p50/p95 | After auth p50/p95 | Before total p95 | After total p95 |
| --- | ---: | ---: | ---: | ---: |
| Super Admin valid | 20.44 / 22.06 ms | 20.72 / 21.77 ms | 24.57 ms | 24.15 ms |
| Tenant Admin valid | 20.62 / 21.27 ms | 20.21 / 20.97 ms | 23.66 ms | 22.55 ms |
| Standard user (`viewer`) | 20.47 / 20.95 ms | 19.92 / 20.45 ms | 22.57 ms | 21.56 ms |
| Logout & re-login | 20.21 / 21.18 ms | 19.90 / 20.51 ms | 23.67 ms | 23.40 ms |
| MFA-enabled (machine only) | 76.26 / 93.25 ms | **20.33 / 40.19 ms** | 114.10 ms | **42.62 ms (-62.6%)** |
| Session expiry | 0.27 / 0.67 ms | 0.27 / 0.47 ms | 0.67 ms | 0.47 ms |
| Invalid wrong password | 20.31 / 20.55 ms | 19.89 / 19.91 ms | 20.59 ms | 19.93 ms |
| Invalid unknown user | 1.15 / 1.39 ms | **19.26 / 19.66 ms** | 1.41 ms | **19.70 ms (parity fixed)** |
| Restricted (`suspended`) | 19.59 / 19.72 ms | 19.56 / 19.79 ms | 19.75 ms | 19.82 ms |

### SQLite
| Scenario | Before auth p50/p95 | After auth p50/p95 | Before total p95 | After total p95 |
| --- | ---: | ---: | ---: | ---: |
| Super Admin valid | 20.01 / 20.54 ms | 20.13 / 20.78 ms | 21.81 ms | 22.15 ms |
| Tenant Admin valid | 19.83 / 20.44 ms | 20.14 / 20.33 ms | 21.29 ms | 21.35 ms |
| Standard user (`viewer`) | 19.75 / 20.37 ms | 19.91 / 20.42 ms | 20.97 ms | 21.00 ms |
| Logout & re-login | 19.80 / 20.35 ms | 20.02 / 20.62 ms | 22.31 ms | 22.74 ms |
| MFA-enabled (machine only) | 74.50 / 75.91 ms | **20.43 / 38.78 ms** | 95.65 ms | **41.00 ms (-57.1%)** |
| Session expiry | 0.17 / 0.49 ms | 0.16 / 0.46 ms | 0.49 ms | 0.46 ms |
| Invalid wrong password | 19.60 / 19.60 ms | 19.78 / 19.86 ms | 19.64 ms | 19.89 ms |
| Invalid unknown user | 0.84 / 1.06 ms | **19.40 / 19.92 ms** | 1.08 ms | **19.96 ms (parity fixed)** |
| Restricted (`suspended`) | 19.33 / 19.45 ms | 19.74 / 19.80 ms | 19.48 ms | 19.83 ms |

## Playwright Real Browser Login → Interactive Dashboard
| Role | Before p50 / p95 (`interactiveNoSkelMs`) | After p50 / p95 (`interactiveNoSkelMs`) | After `fullLoadMs` p95 |
| --- | ---: | ---: | ---: |
| Super Admin | 93.55 / 135.93 ms | 103.90 / **106.99 ms (-21.3%)** | 107.10 ms |
| Tenant Admin | 89.57 / 95.13 ms | 92.81 / 101.15 ms | 101.24 ms |

Raw artifacts in this directory:
- [auth-bench-sqlite-before.json](./auth-bench-sqlite-before.json) · [auth-bench-sqlite-after.json](./auth-bench-sqlite-after.json)
- [auth-bench-mariadb-before.json](./auth-bench-mariadb-before.json) · [auth-bench-mariadb-after.json](./auth-bench-mariadb-after.json) · [auth-bench-mariadb-after-uv8.json](./auth-bench-mariadb-after-uv8.json)
- [auth-browser-before.json](./auth-browser-before.json) · [auth-browser-after.json](./auth-browser-after.json)
