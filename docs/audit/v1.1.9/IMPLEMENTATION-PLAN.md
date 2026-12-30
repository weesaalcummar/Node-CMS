# BasketHunt Enterprise CMS v1.1.9 — Proposed Implementation Plan

**Status:** **PENDING USER APPROVAL** — Phase 1 read-only audit is complete. No functional code changes have been made.

---

## Pre-Requisite: PR #4 (`v1.1.8`) Resolution
- Current branch: `feat/ui-refinement-v1.1.8` @ `95b0b0b`
- PR #4 is **OPEN (Draft)**, `MERGEABLE`, with **all 4 GitHub Actions checks passing** (`mariadb-mysql-validation (24/26)`, `full-suite-and-packaging (24/26)`).
- **Recommended next action before coding:** Authorize whether to merge PR #4 into `main` first (or branch `feat/v1.1.9-audit-remediation` off `95b0b0b` keeping PR #4 intact).

---

## Phased Execution Sequence

### Phase 2 — Security Hardening, DB Integrity & Lightweight Core Optimization
1. **P0 Security & Concurrency Fixes (First PR Commit):**
   - `SEC-01` / `SEC-02`: Replace `getClientIp()` leftmost XFF trust with Fastify `req.ip` + explicit `TRUST_PROXY` config; harden `isSameOriginRequest()`.
   - `DB-01`: Replace singleton `txConnection`/`inTransaction` with scoped `withTransaction(fn)`.
   - `DB-02`: Atomic job claiming in `background_jobs` (`UPDATE ... WHERE status = 'queued'`).
2. **P1 Security Fixes:**
   - `SEC-03`–`SEC-10`: MFA attempt rate limiting & auditing, MFA disable re-auth, `(email, ip)` lockout scoping, fail-closed `resolveActiveTenant()`, cookie-bound pre-auth CSRF (remove `?_csrf`), fail-closed `NODE_ENV` headers, Media REST API RBAC write/delete guards, Vision AI SSRF validation.
3. **Database Migration `0010` & Query Optimization:**
   - `DB-03` / `DB-04`: Add missing 27+ SQLite parity indexes & hot composite indexes on both engines (`background_jobs`, `login_attempts`, `comm_messages`, `webhook_deliveries`, `audit_logs`, `cache_entries`).
   - `DB-05`–`DB-08`: SQLite `WAL` mode, comment-safe read detection, chunked `dumpTableRows()`, periodic pruning of `sessions`/`login_attempts`/`cache_entries`, configurable MariaDB pool size.
   - `DB-09`–`DB-17`: Batch boot seeding, tab-scoped Tenant Admin queries, inline avatar/MFA/OIDC fields in `SessionService.validate()`, fix settings negative caching & invalidation, fix duplicate `/` primary-tenant query, throttle `api_keys.last_used_at` writes, bound unbounded `SELECT`s.
4. **Core Runtime & Frontend Optimization:**
   - `ARCH-01`–`ARCH-05`: Cached maintenance gate, buffered async logger, fast-path hook bypass for `/cms-assets/*` & `/assets/*`, `BoundedTtlMap`, consolidated graceful `onClose` hook, child-worker reload to eliminate ESM module leak.
   - `ARCH-08`–`ARCH-11`: Respect runtime `cmsVersion` in `buildViewContext()`, move `public/assets/aistudio/` (26 MB) out of `public/`, default Nunjucks template cache ON unless `development`, merge duplicate `init()` in `cms.js`.
   - `SEC-11`–`SEC-20`: Timing-safe login dummy check, Vision AI Vault `secret_id` fix, seed `tenant:app:write`, block cross-tenant silent user binding, audit error logging, log query-param redaction.

### Phase 3 — Update Center Reliability & Single Authoritative State
1. **P0 Fixes (`UPD-01`–`UPD-05`):**
   - Clear `maintenance.json` after verified boot health check on both Git activate & rollback.
   - Preserve `productionCommitSha` / `sourceCommitSha` on supervisor rollback.
   - Atomic staging & verified rollback target in `UpdateEngine` (no early delete, no stub release dir, clean partial dirs).
   - Sync `configStore` & `installations.version` on Git activate + DB rollback on switch failure.
   - Validate active release's `package.json` in `app.cjs`.
2. **P1/P2 Fixes (`UPD-06`–`UPD-23`):**
   - Unify dual schedulers onto `activationQueue` with uniform `super_admin` + re-auth + future-date enforcement.
   - Fix `ctx.paths.releasesRoot` typo in `/updates/git/download`.
   - Fix `/super-admin` prefixes in `views/updates/security.njk` & `job-progress.njk`.
   - Fail closed when `RELEASE-SIGNATURE.sig` is absent and trusted keys exist.
   - PID-aware exclusive locks; complete `onReady` verification (pointer + `BUILD-INFO.json` + migrations + asset fingerprint); PID/boot-id aware `bhcms.ts` health check; fix `triggered_by` -> `performed_by`, step 7 tracker status, 50-commit pagination, `git_remote` dropdown, `GET /updates` log spam.
   - Single authoritative version resolver across runtime, UI, CLI, and asset fingerprint.

### Phase 4 — Compiled ZIP Plugin Center Engine
1. Dedicated `trusted_plugin_publishers` Ed25519 trust store (separate from CMS core keys).
2. Standard compiled ZIP package validator & extractor (`plugin.json`, `dist/index.js`, `views/`, `assets/`, `migrations/`, `checksums.json`, `signature.json`), reusing `zip-validator.ts` & `crypto.ts`.
3. Persistent storage layout under `shared/plugins/installed/<pluginId>/releases/<version>/` with atomic `current.json`, staging, backups, and logs.
4. Versioned Plugin SDK + conditional lazy loading (zero runtime cost for disabled plugins) + documented trust boundary.
5. `tenant_plugins` per-tenant assignment table + RBAC-gated `/app/:pluginId` + enforced `rate_limit_rpm` & path confinement + writers for `public_content_declarations` + cache invalidation (`invalidateEnterpriseContextCache()`).
6. Plugin-scoped migration runner (with MariaDB DDL caveat docs) + lifecycle hooks + startup failure quarantine & safe-boot recovery.
7. Full Plugin Center UI tabs wired to real backend endpoints (Upload, Install, Activate, Update, Rollback, Uninstall, Permissions, Diagnostics, Trusted Publishers).

### Phase 5 — CMS & Plugin Compatibility Engine
- Pre-flight check of CMS version, SDK version, Node.js version, DB engine, dependencies, permissions, route collisions, schema compatibility, and active plugins before any core or plugin update.

### Phase 6 — Real Reference Plugin (`BasketHunt Plugin Demo v1.0.0` & `v1.0.1`)
- Compiled ZIP packages signed with isolated test keys demonstrating icon, Super Admin & Tenant Admin menus, permission-gated settings, tenant-scoped table + CRUD, public page, API endpoint, event hook, background job, health check, assets, migration, upgrade `v1.0.0 -> v1.0.1`, and rollback — with zero CMS core edits.

### Phase 7 — Automated Validation & Benchmarks
- Full matrix: Node.js 24 & 26, MariaDB 10.11, MySQL 8.0, SQLite, single-tenant & multi-tenant, fresh install & upgrade.
- Playwright browser E2E for full plugin lifecycle + failure recovery.
- Before/after benchmarks with 0, 1, 5, and 10 plugins (active & inactive).

### Phase 8 — Documentation, Starter Template & Release Packaging
- Updated benchmark & DB optimization reports, Plugin SDK docs & developer handbook, manifest/packaging/signing/lifecycle docs, starter template, reference plugin ZIPs, screenshots, fresh & update CMS ZIPs.
