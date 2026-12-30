# BasketHunt Enterprise CMS v1.1.9 — Complete Read-Only Enterprise Audit

**Date:** 2026-12-30  
**Target Release:** v1.1.9  
**Audited Revision:** `feat/ui-refinement-v1.1.8` @ `95b0b0b` (matches `origin/feat/ui-refinement-v1.1.8`)  
**PR #4 Status:** OPEN (Draft), `MERGEABLE`, base `main` (`af5fa3d`), 72 files changed (`+3,842 / -325`), **all 4 GitHub Actions checks passing** (`mariadb-mysql-validation (24)`, `mariadb-mysql-validation (26)`, `full-suite-and-packaging (24)`, `full-suite-and-packaging (26)`).  
**Audit Scope:** Strictly **read-only** Phase 1 audit. No source code, live server, database, or git branch was modified.

---

## Executive Summary

BasketHunt Enterprise CMS v1.1.8 has a clean Fastify + TypeScript + Nunjucks + HTMX + Alpine.js foundation with strong baseline parameterization, Ed25519 signing primitives, real S3/R2 SigV4 storage, real OIDC/SAML SSO, real SMTP/SES communication outbox, and working release-aware `/cms-assets/<fingerprint>/*` delivery.

However, a line-by-line read-only audit uncovered **critical concurrency, security, update-reliability, and plugin-architecture gaps** that must be resolved in v1.1.9 before production enterprise rollout:

| Severity | Count | Key Themes |
|---|---:|---|
| **P0 (Critical)** | 9 | `X-Forwarded-For` IP spoofing, `isSameOriginRequest()` fail-open, shared singleton DB transaction corruption, non-atomic background job claiming, stuck maintenance mode after Git activate/rollback, supervisor rollback stripping commit SHAs, manual ZIP update destructive ordering, missing DB rollback on Git activate failure, `app.cjs` checking root `package.json` instead of active release |
| **P1 (High)** | 19 | Missing MFA verification rate limiting, unauthenticated-reauth MFA disable, login lockout DoS, `resolveActiveTenant()` primary-tenant fallback, cookie-less pre-auth CSRF fallback, `NODE_ENV` security-header downgrades, sync FS on request hot paths, global hooks running on static assets, ESM module leak on hot reload, unbounded module-level caches, duplicate `onClose` hooks, 27+ SQLite index parity gaps, missing hot query indexes, DDL/MariaDB divergences, unbounded `dumpTableRows()`, conflicting update schedulers, broken `/updates/git/download` metadata path, 404 routes in `security.njk`, skipped signature verification on Git releases, stale lock handling, incomplete `activationQueue` health verification, over-permissive Media REST API RBAC, Vision AI SSRF |
| **P2 (Medium)** | 19 | Boot-time N+1 seeding (~140+ queries), redundant tenant/admin/role/settings queries, unthrottled `api_keys.last_used_at` writes, unbounded `SELECT`s, split-brain version sources, `Update History` actor bug, skipped DB migration step in tracker, 50-commit truncation, `git_remote` dropdown loss, `GET /updates` log spam, non-transactional `restoreBackup()`, unused `clearReleaseAssetCaches()`, missing `update_jobs` rollback record, Vision AI Vault secret name/ID bug, unseeded `tenant:app:write` permission, cross-tenant user attachment without consent, unenforced plugin API rate limits, missing `tenant_plugins` / stale plugin cache, `26 MB` unused `public/assets/aistudio/` bloat |
| **P3 (Low)** | 11 | Duplicate `init()` in `cms.js`, dead code, hardcoded `PRIMARY_TENANT_ID`, legacy redirect hops, incomplete plugin update branch, unbounded `keyRateBuckets`, query-param log redaction, TOTP window replay, `blockedPrefixes` percent-encoding, cookie `SameSite=none` auto-downgrade, `scrypt` parameter caps |

---

## Core Architecture Findings Summary

| ID | Priority | Feature | Source File | Evidence | Current Behavior | Expected Behavior | Recommended Correction | Regression Risk | Verification Method |
|---|---|---|---|---|---|---|---|---|---|
| ARCH-01 | P1 | Maintenance Gate & Hot-Path Sync FS | `src/middleware/maintenance.ts:19-25`, `src/core/app-factory.ts:390`, `src/core/logger.ts:91-94`, `src/core/release-assets.ts:154-169`, `src/core/health-service.ts:55-62,134`, `bootstrap/supervisor.mjs:159-185,323-330` | `readJsonIfExists`, `fs.appendFileSync`, `fs.statSync`, `fs.accessSync`, `fs.existsSync` on every request | Blocks Node.js event loop on concurrent traffic and slow/shared filesystems | Non-blocking I/O with short-TTL/watch-based cache for maintenance state & buffered async logger | Cache maintenance state with `fs.watch` or 500ms TTL; switch logger to write stream; use async `fs.promises.stat` | Low | Unit test + load benchmark checking event-loop delay |
| ARCH-02 | P1 | Global Hooks on Static Assets | `src/core/app-factory.ts:340-416`, `418-502` | `onRequest` runs `urlPath` lowercasing, `blockedPrefixes.some()`, and `ctx.maintenance.isActive()` on every request including `/assets/*` and `/cms-assets/*` | Every static asset triggers maintenance file read and `preHandler` prefix checks | Fast-path bypass for immutable public static assets and `/livez`/`/readyz` | Early return in `onRequest`/`preHandler` or isolate static routes in encapsulated Fastify plugin scope | Low | Benchmark verifying 0 FS/DB ops on `/cms-assets/*` |
| ARCH-03 | P1 | ESM Memory Leak on Hot Reload | `bootstrap/supervisor.mjs:238` | `await import(\`${pathToFileURL(target.entryFile).href}?boot=${Date.now()}\`)` | V8 retains every reloaded module graph forever | Zero-leak reload | Spawn child worker process or recycle worker on reload | Medium | Repeated reload RSS measurement test |
| ARCH-04 | P1 | Unbounded Module-Level Caches | `src/enterprise/enterprise-context.ts:98-100`, `src/core/release-assets.ts:25-26`, `src/dashboard/dashboard-routes.ts:29-55`, `src/enterprise/ip-policy.ts:249-250`, `src/enterprise/rbac-service.ts:12`, `src/updater/update-security-routes.ts:12-30` | Plain `Map` instances checked only on read; expired keys never evicted | Memory grows monotonically with tenant/IP/key churn | Bounded LRU + periodic TTL eviction sweep (`.unref()`) | Introduce shared `BoundedTtlMap<K,V>` helper | Low | Unit test with max-size eviction |
| ARCH-05 | P1 | Duplicate `onClose` & Unsafe Shutdown | `src/core/app-factory.ts:569-574,658-660`, `src/core/release-manager.ts:165-171`, `bootstrap/supervisor.mjs:306-318,333-354` | Two `onClose` hooks close `dbManager` without awaiting in-flight job/backfill promises; `gracefulShutdown` doesn't await `listener.close()` | Risk of mid-query DB closure and dropped requests | Graceful drain of HTTP listeners & background promises before closing DB | Consolidate single `onClose` hook; track in-flight promises; await `listener.close()` with timeout | Medium | Shutdown integration test under active job/request |
| ARCH-06 | P2 | Duplicated Bootstrap & Utilities | `app.cjs:49-137`, `bootstrap/supervisor.mjs:23-76`, `src/server.ts:7-32`, `src/core/paths.ts:57-155`, `src/core/app-factory.ts:232-253` | `.env` parsing, `sharedRoot`, dir creation, `computeInitials`, `hashAsset` duplicated 2–3× | Drift risk across entrypoints | Single shared module for each helper | Consolidate during Phase 2 cleanup | Low | Existing packaging & unit tests |
| ARCH-07 | P2 | Standalone Startup Continues After DB Failure | `src/core/app-factory.ts:116-148`, `src/server.ts:46-49` | Only throws when `options.supervised === true` | Standalone server listens and returns 500s | Fail fast or enter explicit degraded recovery mode | Throw on fatal DB failure unless recovery mode flag set | Low | Startup test with invalid DB |
| ARCH-08 | P2 | `buildViewContext()` Overwrites `cmsVersion` | `src/core/view-context.ts:4-10` | `cmsVersion: CMS_VERSION` ignores `data.cmsVersion` | Routes passing `ctx.configStore.getCurrentVersion()` are silently overwritten | Respect authoritative runtime version (`data.cmsVersion ?? CMS_VERSION`) | Align with Phase 3 single authoritative version state | Low | `view-version.test.ts` + Update Center test |
| ARCH-09 | P2 | Unused `public/assets/aistudio/` Bloat (26 MB) | `public/assets/aistudio/` (20 PNGs + 1 PDF) | `du -sh public/assets/*` reports `26M` vs `232K` for real CMS assets | Bloats release archives, staging copies, and asset fingerprinting | Remove or move reference screenshots/PDF out of `public/assets/` | Exclude/relocate to `docs/` (outside `public/`) | Low | Release zip size & asset manifest check |
| ARCH-10 | P2 | Template Caching & Static `Cache-Control` Mismatch | `src/core/app-factory.ts:227-231,279-289` | `noCache: process.env.NODE_ENV !== 'production'`; `maxAge: '30d'` overwritten to `max-age=604800` | Unset `NODE_ENV` forces disk recompilation of every template on every request | Default template caching ON unless `NODE_ENV === 'development'`; align `maxAge` | Update config & document in OLSPanel guide | Low | Header & TTFB check without `NODE_ENV` |
| ARCH-11 | P3 | Duplicate `init()` in `cms.js` | `public/assets/js/cms.js:206-248` | Second `init: function ()` silently overwrites the first | Sidebar active-link/group sync on HTMX navigation never binds | Both listener groups execute on shell init | Merge into a single `init()` method | Low | Playwright HTMX navigation sidebar check |
| ARCH-12 | P3 | Minor Dead Code | `src/dashboard/dashboard-routes.ts:10,18`, `src/auth/auth-routes.ts:127-138`, `src/core/paths.ts:36-45` | Unused imports `PRODUCT_ID`, `MigrationEngine`, unused `detectImageExt()`, fragile `dist` check | Maintenance noise | Remove dead code | Clean up in Phase 2 | Low | `npm run lint` + `npm test` |

---

## Companion Audit Deliverables

- [FEATURE-INVENTORY.md](./FEATURE-INVENTORY.md) — Complete classification of all 27 modules & admin pages
- [DATABASE-QUERY-AUDIT.md](./DATABASE-QUERY-AUDIT.md) — All 46 tables, index parity gaps, concurrency bugs, and query hotspots
- [PERFORMANCE-BASELINE.md](./PERFORMANCE-BASELINE.md) — 30-req/route SQLite baseline benchmarks, memory, event-loop, and SQL traces
- [UPDATE-CENTER-AUDIT.md](./UPDATE-CENTER-AUDIT.md) — End-to-end Update Center, supervisor, restart, and release-asset audit (23 findings)
- [PLUGIN-ARCHITECTURE-AUDIT.md](./PLUGIN-ARCHITECTURE-AUDIT.md) — Plugin Center metadata vs. executable runtime gap analysis & Phase 4 blueprint
- [SECURITY-AND-RELIABILITY-AUDIT.md](./SECURITY-AND-RELIABILITY-AUDIT.md) — Defensive security & isolation audit (auth, CSRF, IP spoofing, MFA, RBAC, SSRF)
- [IMPLEMENTATION-PLAN.md](./IMPLEMENTATION-PLAN.md) — Prioritized, phased implementation sequence for v1.1.9 (awaiting approval)
