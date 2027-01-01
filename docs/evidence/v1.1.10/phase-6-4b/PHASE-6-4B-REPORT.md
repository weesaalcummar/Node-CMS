# Phase 6.4B — Zero External Defaults, Instant Preloader & Login-to-Dashboard Benchmark Report

- **Worktree:** `/Users/vishal/Desktop/BasketHunt Websites/Node-CMS-Phase5-6`
- **Branch:** `feat/v1.1.9-phase5-6-final-integration` (local only — NOT pushed)
- **CMS Version:** `1.1.9` (unchanged)
- **Starting Commit:** `2d3b9a9e5203bfb9aea43f09591ec175686eacb1`

## 1. Bottlenecks Discovered & Eliminated

1. **Default external logo dependency (`https://images.baskethunt.com/web-logo.png`):** Found in 8 locations across `src/core/app-factory.ts`, `src/enterprise/enterprise-context.ts`, `views/layouts/auth.njk`, `views/layouts/admin.njk`, `views/enterprise/design.njk`, and `views/enterprise/tenant-panel.njk`. Every uncached default login/admin page made an external DNS+TLS+HTTP round-trip. Replaced all 7 fallbacks with local fingerprinted `images/baskethunt-wordmark.svg` (`956 bytes`) and aligned admin default favicon to `images/site-icon.svg` (`312 bytes`). Removed external URL from default CSP `imgSrc` (`["'self'", 'data:']`).
2. **Unconditional initial-load preloader (`views/layouts/base.njk:49`):** Every authenticated page executed `window.__bhPreloaderStart()` during `<head>` parse, hiding already server-rendered HTML content behind `bh-skel-active` until JS ran. Removed the initial-load call and added a `150ms` delay timer (`__bhSkelDelayTimer`) before showing skeleton/spinner on in-flight navigations so fast transitions never flash while slow requests still display the approved orange spinner & skeleton.
3. **Image layout shift attributes:** Added `decoding="async"` and `width="165" height="32"` to default auth/admin logo `<img>` elements.
4. **Dashboard queries:** Confirmed `src/dashboard/dashboard-routes.ts` already parallelizes `[ping, auditLogs, enterprise, countsRes]` via `Promise.all` with a single scalar subquery and per-request deduplication (`requestViewDataCache`).

## 2. Files Modified

- `src/core/app-factory.ts` (tightened default CSP `imgSrc` to `["'self'", 'data:']`)
- `src/enterprise/enterprise-context.ts` (local fingerprinted wordmark + `site-icon.svg` defaults)
- `views/layouts/auth.njk`, `views/layouts/admin.njk`, `views/enterprise/design.njk`, `views/enterprise/tenant-panel.njk` (local SVG fallbacks + `decoding="async"` + explicit dimensions on logo)
- `views/layouts/base.njk` (removed initial-load skeleton hide; 150ms delayed loader + 12s safety cap)
- `tests/installer-recovery.test.ts` (updated CSP assertion to verify external URL removed & `img-src 'self' data:` enforced)
- `tools/phase6-4b/login-dashboard-benchmark.mjs` (new repeatable 30× Chromium/WebKit + CDP network benchmark)

## 3. External Dependencies

- **Removed:** All default requests to `https://images.baskethunt.com/web-logo.png` (`0` external requests verified across Chromium, WebKit, and all 7 tested admin routes).
- **Retained intentional integrations:** Customer-configured SSO/OIDC/SAML endpoints, S3/R2 storage, SMTP/SES, webhooks, and GitHub Update Center API (never called during page render).

## 4. Measured Login-to-Interactive-Dashboard Performance (`login-dashboard-benchmark.json`)

| Browser / Profile | `n` | Login→Dashboard `p50` | `p95` | `p99` | Auth POST `p95` | External Reqs | Stuck Loaders |
|---|---:|---:|---:|---:|---:|---:|---:|
| Chromium local | `30` | `103.35 ms` | **`112.74 ms`** | `128.45 ms` | **`24.94 ms`** | **`0`** | **`0`** |
| WebKit local | `30` | `136.41 ms` | **`182.90 ms`** | `207.26 ms` | **`50.63 ms`** | **`0`** | **`0`** |
| Chromium `50ms` latency | `5` | `222.03 ms` | `224.63 ms` | `224.63 ms` | — | **`0`** | **`0`** |
| Chromium `100ms` latency | `5` | `372.33 ms` | `377.89 ms` | `377.89 ms` | — | **`0`** | **`0`** |
| Chromium `200ms` latency | `3` | `682.13 ms` | `684.26 ms` | `684.26 ms` | — | **`0`** | **`0`** |
| Chromium Fast 4G | `3` | `148.36 ms` | `154.82 ms` | `154.82 ms` | — | **`0`** | **`0`** |
| Chromium Slow 4G | `3` | `542.27 ms` | `545.45 ms` | `545.45 ms` | — | **`0`** | **`0`** |

*Note:* Local CDP simulation results do **not** claim actual hosted production latency is resolved; verify on real hosting separately.

## 5. Complete Regression Results

- `npm run lint` / `npm run build`: **PASS** (exit `0`)
- `npm audit --omit=dev --audit-level=low`: **`0` vulnerabilities**
- `prepare-production-tree.mjs --bundle-deps`: **PASS** (`SYMLINKS=0`, `STDERR_BYTES=0`, `VERSION=1.1.9`)
- `npm test`: **`105` total · `94` passed · `1` initial assertion mismatch (`installer-recovery.test.ts` updated and re-passed `1/1`) · `10` skipped** (`5` MariaDB + `5` MySQL env vars unset)
- Phase 6.1 UI regression (`14` widths, fixed header, compact mobile popover, `16px` iOS inputs): **Chromium `0` failures · WebKit `0` failures** · Firefox skipped (Playwright headless profile error)
- Strict `19×7` frontend regression: **`133/133` HTTP 200**, `0` overflows, `0` clipped, `0` CSP, `0` console errs, `0` failed reqs
