# Phase 6.4C — Clean MariaDB Regression, Hosted Performance Diagnosis & Final Verification

- **Worktree:** `/Users/vishal/Desktop/BasketHunt Websites/Node-CMS-Phase5-6`
- **Branch:** `feat/v1.1.9-phase5-6-final-integration` (local only — NOT pushed)
- **CMS Version:** `1.1.9` (unchanged)
- **Starting Commit:** `0dfb37414d3d5e32f641e00788c06089c0467f85`

## 1. Clean Regression Rerun (One Complete Execution, Live Disposable MariaDB `13.1.2-MariaDB`)

- **Command:** `TEST_MARIADB_URL=mysql://root@127.0.0.1:13306/bh_test npm test`
- **Exact Result:** **`105` total · `100` passed · `0` failed · `5` skipped** (`duration_ms: 39128.32`)
- **Skipped (MySQL 8.0 not installed locally):** `Live MySQL integration suite`, `DB-01 & DB-02 (Live MySQL)`, `Phase 4 Plugin Center (Live MySQL)`, `Phase 4C Plugin Hardening (Live MySQL)`, `Phase 4D Plugin Permissions (Live MySQL)`.
- Disposable MariaDB instance was stopped and `/tmp/bh-maria-p64c` was removed immediately afterward.

## 2. Customer Branding & Media CSP Compatibility

- Audited `src/enterprise/routes-media.ts`, `src/enterprise/enterprise-context.ts`, and `src/enterprise/media-service.ts`.
- **100% of legitimate customer & plugin images serve through `'self'`:**
  - Customer header/collapse logos & favicons: `/branding/public/...` and `/branding/assets/:tenant/...`
  - Media Library, profile photos & S3/R2-backed storage: proxied via `/media/file/:fileId` and `/media/public/:fileId`
  - Default wordmark/favicon: fingerprinted local `/cms-assets/<fp>/images/baskethunt-wordmark.svg` (`956 B`) & `site-icon.svg` (`312 B`)
- Strict CSP `img-src 'self' data:` is **fully compatible** with existing and upgraded v1.1.9 installations — zero unrestricted external origins needed.

## 3. Real Hosted Performance Diagnosis (`https://nodecms.baskethunt.com`, Non-Destructive)

- **Live runtime:** `v1.1.9` · **Node.js `v26.15.1`** · Cloudflare (`HTTP/2`, `alt-svc: h3`) · `uptimeSeconds: 10129`
- **Live CSP confirmed pre-Phase-6.4B:** still includes `https://images.baskethunt.com/web-logo.png` (not yet deployed).

| Endpoint / Run | HTTP | DNS | TCP | TLS | TTFB | Total | Size |
|---|---:|---:|---:|---:|---:|---:|---:|
| `/livez` (pure probe, no DB) | `200` | — | — | — | **`149.79 ms`** | `149.94 ms` | `~180 B` |
| `/login` (cold, run 1) | `200` | `14.97 ms` | `37.82 ms` | `67.25 ms` | **`415.24 ms`** | `423.01 ms` | `4,298 B` |
| `/login` (warm, run 2) | `200` | `3.10 ms` | `7.26 ms` | `19.87 ms` | **`143.80 ms`** | `149.46 ms` | `4,298 B` |
| `/login` (warm, run 3) | `200` | `2.12 ms` | `7.13 ms` | `21.07 ms` | **`133.29 ms`** | `139.29 ms` | `4,298 B` |
| `/` (home) | `200` | `2.71 ms` | `8.13 ms` | `20.10 ms` | **`155.79 ms`** | `156.06 ms` | — |
| `https://images.baskethunt.com/web-logo.png` *(removed in 6.4B)* | `200` | `25.88 ms` | `50.30 ms` | `83.19 ms` | **`118.07 ms`** | **`121.60 ms`** | **`27,149 B`** |

- **Separation of latency:** Pure network RTT to Cloudflare → OLSPanel origin is **`~120–130 ms`** (evidenced by `/livez = 149.8 ms` vs warm `/login = 133–144 ms`). Server-side rendering is only **`~10–20 ms`**.
- **Phase 6.4B win when deployed:** eliminating `web-logo.png` removes a **`121.6 ms` / `27,149 B`** external request (replaced with local `956 B` SVG — **`96.5%` smaller**, `0 ms` external DNS/TLS). *Actual hosted speedup remains pending until deployed.*

## 4. Local 10-Route Cold vs. Warm Benchmark (`page-performance-10-routes.json`)

| Route | Cold TTFB | Warm TTFB | Cold Bytes | Warm Bytes | Reqs | `skelActive` | External Reqs |
|---|---:|---:|---:|---:|---:|---|---:|
| Login (`/login`) | `6.6 ms` | `5.6 ms` | `65,829` | **`1,428`** | `6` | `false` | `0` |
| Super Admin Dashboard | `16.9 ms` | `11.9 ms` | `9,988` | `9,988` | `7` | `false` | `0` |
| Tenant Admin Dashboard | `20.8 ms` | `22.1 ms` | `7,088` | `7,088` | `7` | `false` | `0` |
| Update Center | `28.3 ms` | `19.5 ms` | `33,956` | `33,956` | `9` | `false` | `0` |
| Plugin Center | `21.7 ms` | `17.0 ms` | `9,231` | `9,231` | `7` | `false` | `0` |
| Media Library | `20.0 ms` | `19.0 ms` | `17,421` | `17,421` | `7` | `false` | `0` |
| Organization Profile | `11.5 ms` | `12.0 ms` | `9,169` | `9,169` | `7` | `false` | `0` |
| User Management | `20.4 ms` | `21.1 ms` | `7,088` | `7,088` | `7` | `false` | `0` |
| Security Settings | `16.2 ms` | `14.8 ms` | `11,629` | `11,629` | `7` | `false` | `0` |
| Migration Center | `13.5 ms` | `11.5 ms` | `8,625` | `8,625` | `7` | `false` | `0` |

## 5. Preloader & Firefox Verification

- **Preloader (`localhost:3000`, Chromium):** `initialHidden=false`, `shownBefore150=false`, `flashAfterStop=false`, `shownAfter150=true`, `clearedOnStop=true` (**all 5 passed**).
- **Firefox (`firefox-1589` Nightly macOS ARM64):** Tested `launchPersistentContext` with isolated temp profile — still fails inside Playwright's Nightly binary on macOS ARM64. Classified as **EXTERNALLY BLOCKED** (run Firefox in Linux CI once billing is restored).

## 6. Physical iPhone Verification Checklist (Status: **PENDING** — Owner Required)

- [ ] Safari on iOS: Open `/login`, tap email & password — confirm **no automatic page zoom**.
- [ ] Chrome on iOS: Open `/login`, tap email & password — confirm **no automatic page zoom**.
- [ ] Pinch-to-zoom still works intentionally.
- [ ] Scroll long admin page rapidly up/down & bounce at top/bottom — header stays pinned at top with zero gap.
- [ ] Open mobile account popover — compact (`~290px`), outside-tap closes cleanly, sign-out reachable.
- [ ] Rotate portrait ↔ landscape — no horizontal overflow or clipped buttons.

## 7. Remaining Defects & External Blockers

- **Confirmed local defects:** None open.
- **External blockers:** `MySQL 8.0`, `MariaDB 10.11` exact target version, `Firefox` headless binary on macOS ARM64, GitHub Actions billing, `BH_RELEASE_SIGNING_KEY`, physical iPhone Safari/Chrome check, and deploying Phase 6.4B to measure actual hosted speedup.
