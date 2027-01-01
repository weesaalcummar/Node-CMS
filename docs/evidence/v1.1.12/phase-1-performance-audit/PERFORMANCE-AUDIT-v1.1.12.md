# BasketHunt Enterprise CMS v1.1.12 — Phase 1 Performance Audit

**Date:** 2027-01-01
**Baseline Version:** `v1.1.11` (commit `58d45886b20399153b915f6959d27a25dd3fd414`, preserving application switcher refinements)
**Audit Mode:** Strictly diagnostic — zero application source modifications.

## 1. Environment & Methodology
- **Hardware:** Apple M5, 10 cores, 16 GiB RAM (`17,179,869,184` bytes)
- **OS:** macOS `Darwin 27.2.0 arm64`
- **Runtime:** Node.js `v24.24.0`
- **Production Server Mode:** Real `node app.cjs` with `NODE_ENV=production`
- **Database Benchmarked:** Disposable SQLite (`1K`, `10K`, `100K` rows). MariaDB binary (`/Users/vishal/.homebrew/bin/mysqld`) is present locally but no test daemon was booted during this read-only audit; MariaDB pool config was audited statically (`src/database/mariadb-adapter.ts:43–60`).
- **Sampling:** 100 measured warm HTTP requests per route, concurrency sweep (`1, 5, 10, 25, 50, 100`), 100 valid Super Admin / 30 App Admin / 30 wrong password / 30 unknown email auth timings, 10 cold-cache + 30 warm-cache Playwright Chromium journeys.
- **Evidence Files:**
  - `PERFORMANCE-BASELINE-v1.1.12.json`
  - `AUTHENTICATION-PROFILING-v1.1.12.json`
  - `DATABASE-PROFILING-v1.1.12.json`
  - `FRONTEND-PROFILING-v1.1.12.json`

> [!NOTE]
> Localhost server timings measure **origin processing only**. Real production latency in Delhi/Noida includes DNS resolution, TCP/TLS handshake, Cloudflare routing/Tunnel, and OpenLiteSpeed proxy overhead, which are reported separately in Section 5.

## 2. Measured Performance vs Aggressive Targets

| Metric | Target (p95) | Measured (Localhost `node app.cjs`) | Measured (Public Prod Probe) | Status |
| --- | --- | --- | --- | --- |
| Liveness (`/livez`) | `<5 ms` | **`0.17 ms`** (36,198 rps @ c=100) | N/A | **PASS** |
| Readiness (`/readyz`) | `<5 ms` | **`0.20 ms`** | N/A | **PASS** |
| Login HTML (`GET /login`) | `<5 ms` | `0.16 ms` (302 auth'd); unauth SSR not isolated | `284.3 ms` (nodecms), `265.8 ms` (cloudpanel) | **PARTIALLY VERIFIED** |
| Complete Credential Auth (`POST /login`) | `<20 ms` | **`20.21 ms`** (SA), **`31.16 ms`** (TA) | `470 ms` (nodecms HAR), `279 ms` (cloudpanel HAR) | **BLOCKED BY `scrypt`** |
| Super Admin Dashboard (`/super-admin`) | `<20 ms` | **`0.93 ms`** (`67.6 KB` raw / `9.2 KB` br) | `307 ms` (nodecms HAR), `223 ms` (cloudpanel HAR) | **PASS (Origin)** |
| Update Center (`/super-admin/updates`) | `<20 ms` | **`10.36 ms`** (`95.5 KB` raw / `15.8 KB` br) | N/A | **OUTLIER (11× slower)** |
| Indexed DB Query (`auditRecent12` @ 100K) | `<2 ms` | **`0.015 ms`** | N/A | **PASS** |
| Filtered Audit Query (`auditFilterByEvent` @ 100K) | `<2 ms` | **`3.361 ms`** (`USE TEMP B-TREE`) | N/A | **FAIL** |
| Static Asset Origin | `<5 ms` | Cached in browser (`0 ms` warm) | `187–337 ms` (cloudpanel HAR) | **PARTIALLY VERIFIED** |
| Browser DOM / Load (`/super-admin`) | — | DCL **`23.4 ms`**, Load **`28.9 ms`**, `0` ext reqs | `868 ms` (nodecms), `872 ms` (cloudpanel) | **PASS (Origin)** |
| Playwright `networkidle` (includes +500ms idle wait) | — | Cold `590.0 ms` (POST→dash), Warm `521.7 ms` | — | **Measured** |

## 3. Confirmed Findings Registry

| ID | Severity | Location | Classification | Summary & Measured Cost |
| --- | --- | --- | --- | --- |
| **AUTH-01** | **HIGH** | `src/auth/password.ts:3` | **VERIFIED** | `scrypt(N=16384, r=8, p=1)` takes **`17.69 ms` p50 / `18.94 ms` p95** (valid) and **`17.53 ms` p50 / `17.96 ms` p95** (dummy) on Apple M5 — `93–94%` of total login latency. On slower cloud vCPUs this becomes `35–80+ ms`. **Sub-20 ms p95 auth is NOT achievable without weakening security.** |
| **AUTH-02** | **HIGH** | `src/auth/password.ts:15` | **VERIFIED** | `scrypt` shares Node's default libuv threadpool (`UV_THREADPOOL_SIZE=4`). At `c=16`, p95 spikes to **`80.22 ms`** (capped at `199 rps`). Setting `UV_THREADPOOL_SIZE=10` raises throughput **`+62%`** (`322.66 rps`). |
| **UPD-SCHED-01** | **HIGH** | `src/updater/auto-update-scheduler.ts:10,41` | **VERIFIED** | `DEFAULT_CHECK_INTERVAL_MS = 5 * 60 * 1000` polls GitHub **288 times/day** per installation using an in-memory `setInterval` with no persisted `nextCheckAt` or cross-process lock. |
| **UPD-PAGE-01** | **HIGH** | `src/updater/updater-routes.ts:34–55` | **VERIFIED** | `/super-admin/updates` takes **`9.52 ms` p50 / `10.36 ms` p95** (**11× slower** than sibling routes at `0.53–0.93 ms`) due to 9 synchronous filesystem/JSON reads + unconditional `history`/`backups`/`latestJob`/`pendingMigrations` queries on every load (`95.5 KB` HTML). |
| **FE-FAV-01** | **HIGH** | `views/layouts/base.njk:9` & `src/enterprise/enterprise-context.ts:379` | **VERIFIED** | Template checks `activeBranding.faviconRef` (camelCase), while context returns `favicon_ref` (snake_case). Always falls through to `{% else %}` and omits `&size=32`, explaining why `cloudpanel.baskethunt.com` returned an un-sized **`133,570 B` SVG** declared as `type="image/png"`. Also missing `64`/`128` in `FAVICON_SIZES` (`src/enterprise/favicon-service.ts:6`). |
| **DB-AUDIT-01** | **MEDIUM** | `migrations/` (`audit_logs` indexes) | **VERIFIED** | `WHERE event_type = ? ORDER BY created_at DESC LIMIT 25` hits `USE TEMP B-TREE FOR ORDER BY`, degrading from `0.043 ms` (1K) → `0.266 ms` (10K) → **`3.361 ms`** p95 (100K, **78× slower**). |
| **CF-HSTS-01** | **MEDIUM** | Cloudflare Edge (`nodecms.baskethunt.com`) | **VERIFIED** | Live public probe confirms `strict-transport-security: max-age=0; includeSubDomains; preload` on `nodecms.baskethunt.com`, overriding Fastify Helmet's `max-age=31536000`. `cloudpanel.baskethunt.com` preserves `max-age=31536000`. |
| **ASSET-01** | **MEDIUM** | `src/core/app-factory.ts:624–645,669` | **VERIFIED** | `/cms-assets/:fingerprint/*` calls synchronous `fs.statSync()` on every request and streams via `fs.createReadStream()` without an in-memory buffer cache for tiny immutable assets; `/favicon.ico` returns a `302` redirect instead of serving `site-icon-32.png` directly (extra RTT). |
| **SESSION-01** | **LOW** | `src/auth/session.ts:121–133` | **VERIFIED** | Wide `JOIN` loading `directory_apps_json` and `avatar_ref` on every authenticated request (including API calls); currently `0.053 ms` p50 / `0.074 ms` p95 on SQLite, higher on remote MariaDB. |
| **BOOT-01** | **LOW** | `src/core/release-assets.ts:75–107` | **VERIFIED** | `getBuildFingerprint()` synchronously reads and SHA-256 hashes every file in `public/assets/` during startup (`311 ms` total boot time on M5). |
| **CF-RL-01** | **LOW** | Cloudflare Edge (`nodecms.baskethunt.com`) | **EXTERNALLY BLOCKED** | Rocket Loader / Beacon scripts were not present in the first `4 KB` of our non-browser public curl probe, but appeared in the browser HAR (causing canceled JS & CSP conflicts). Requires owner verification in Cloudflare Dashboard. |
| **DB-MARIA-01** | **LOW** | `src/database/mariadb-adapter.ts:43` | **EXTERNALLY BLOCKED** | MariaDB live scaling benchmark requires booting an isolated MariaDB daemon; static audit confirms `connectionLimit=16`, `queueLimit=100`, `multipleStatements=false`. |

## 4. Public Network Probe Summary (Non-Destructive)

| Endpoint | DNS | TCP | TLS | TTFB | Total | HTTP | Encoding | HSTS | Server / Ray |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `nodecms.baskethunt.com/` | `270.6 ms` | `59.6 ms` | `71.4 ms` | `201.7 ms` | `202.0 ms` | `1.1` | `br` | **`max-age=0`** | `cloudflare` (`DEL`) |
| `nodecms.baskethunt.com/login` | (reused) | `0 ms` | `0 ms` | `284.3 ms` | `284.4 ms` | `1.1` | `br` | **`max-age=0`** | `cloudflare` (`DEL`) |
| `cloudpanel.baskethunt.com/` | `159.4 ms` | `157.2 ms` | `309.0 ms` | `473.2 ms` | `473.3 ms` | `1.1` | `br` | `max-age=31536000` | `LiteSpeed` |
| `cloudpanel.baskethunt.com/login` | (reused) | `0 ms` | `0 ms` | `265.8 ms` | `265.9 ms` | `1.1` | `br` | `max-age=31536000` | `LiteSpeed` |

## 5. Update Scheduler Audit (`src/updater/auto-update-scheduler.ts`)
- **Current interval:** `5 * 60 * 1000` ms (**5 minutes** / 288 checks per day).
- **Restart survival:** None — in-memory `setInterval` resets on every restart.
- **Multi-process safety:** In-memory boolean `tickInProgress` only; concurrent processes can duplicate checks.
- **Recommended v1.1.12 design (not implemented yet):**
  - Default **rolling 24-hour** interval, configurable per installation (hourly presets: `1h, 6h, 12h, 24h, 48h, 168h`).
  - Persist `nextCheckAt`, `lastCheckAt`, and lock owner in `update-state` / DB.
  - Retain instant manual checks anytime with exponential backoff on transient GitHub failures.
