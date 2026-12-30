# BasketHunt Enterprise CMS v1.1.9 — Plugin Center & Architecture Audit

**Audited Revision:** `feat/ui-refinement-v1.1.8` @ `95b0b0b`

## Executive Summary

The existing Plugin Center is a **governance metadata registry and static manifest compliance gatekeeper**, **NOT** an executable compiled-plugin engine.

- Installing/activating a plugin today writes a JSON row to `plugins`, creates a `plugin_compliance_reports` row, registers `permissions` (scoped `'tenant'`) and `api_operations`, and shows a sidebar link to `/app/:pluginId`.
- Calling `POST /api/v1/plugins/:pluginId/:operation` or `POST /app/:pluginId/action` runs `executeGovernedPluginOperation()` (`src/enterprise/plugin-sdk.ts:206`), which only enforces quota/permissions and returns the top 20 `search_index_entries` (GET) or `{ accepted: true, payload }` (POST). **Zero plugin code is ever uploaded, verified, loaded, executed, isolated, migrated, or updated.**

---

## 1. Current Capability Matrix

| Area | Status | Evidence & Findings |
|---|---|---|
| Manifest Validation | Partial (Regex-only) | `src/enterprise/plugin-validator.ts:95` checks SemVer, `/baskethunt/i` author, and 7 regex rules against optional `sourceSnippet`/`prohibitedFlags`/`files`. No ZIP extraction, AST parsing, or signature verification. |
| Approved Catalog | Hardcoded Metadata | `APPROVED_CATALOG_MANIFESTS` (`src/enterprise/plugin-sdk.ts:24`) hardcodes 2 entries (`bh-content-blocks`, `bh-catalog-core`) with no bundles or remote fetch. |
| Permissions | Implemented (DB) | `registerPluginCapabilities()` (`plugin-sdk.ts:94`) validates `ns:perm`, blocks `platform:*`, inserts into `permissions` (`scope = 'tenant'`), never auto-grants. |
| API Capabilities | Partial | Registers `api_operations` and gates `/api/v1/plugins/:pluginId/:operation` (`routes-api.ts:403`). **Bugs:** `rate_limit_rpm` queried (`plugin-sdk.ts:242`) but never enforced; `cap.path` accepts any `/api/v1/*` instead of scoping to `/api/v1/plugins/${pluginId}/`. |
| Toggling | Implemented (Stale Cache) | `POST /super-admin/plugins/:pluginId/toggle` (`routes-governance.ts:253`) updates `plugins.status` and `api_operations`, but **never calls `invalidateEnterpriseContextCache()`** (unused anywhere in `src/`), leaving menus stale for up to 10s. |
| Tenant Assignment | **Missing** | No `tenant_plugins` join table. Active+verified plugins appear in `tenantAppMenus` for **all tenants** (`enterprise-context.ts:575`). |
| Public Routes | Read-Side Orphan | `routes-public.ts:31` reads `public_content_declarations`, but **nothing in `src/` ever writes to that table**. |
| Menus | Basic Link Only | Exposes `/app/:pluginId` links without custom icons, labels, ordering, or sub-menus. |
| DB Tables / Migrations | **Missing** | No plugin-owned table namespaces, migration runner, checksums, or rollback tracking. |
| Execution & Isolation | **Missing** | No compiled artifact loader, lifecycle hooks, SDK injection, worker/process sandbox, or resource limits. |
| Plugin Updates | Interface Only | `views/enterprise/plugins.njk:211` (`tab=updates`) links statically to `/updates`. |
| Startup Registration | **Missing** | No plugin loader runs at server boot. |
| UI & Update Consistency | Minor (P3) | `views/enterprise/plugins.njk` uses legacy `/plugins?tab=...` URLs; `routes-governance.ts:142` update branch omits `api_capabilities_json` and `requires_restart`. |

---

## 2. Prioritized Plugin Center Findings

| ID | Priority | Feature | Source File | Issue |
|---|---|---|---|---|
| PLG-01 | P1 | Compiled ZIP Plugin Engine Missing | `src/enterprise/plugin-sdk.ts`, `routes-governance.ts` | No upload, extraction, signature verification, persistent release storage, loader, or execution runtime. |
| PLG-02 | P2 | Unenforced API Rate Limit & Path Escape | `src/enterprise/plugin-sdk.ts:242,276` | `rate_limit_rpm` unused; `cap.path` allows arbitrary `/api/v1/*` paths outside plugin namespace. |
| PLG-03 | P2 | Missing Tenant Assignment & Stale Menu Cache | `src/enterprise/enterprise-context.ts:108,575`, `routes-governance.ts:253` | All tenants see all active plugins; `invalidateEnterpriseContextCache()` never invoked. |
| PLG-04 | P2 | Orphaned `public_content_declarations` | `src/enterprise/routes-public.ts:31` | Read-only table with zero writers; plugins cannot declare public routes. |
| PLG-05 | P3 | Incomplete Update Branch & Legacy URLs | `src/enterprise/routes-governance.ts:142`, `views/enterprise/plugins.njk` | `validate-install` update branch drops `api_capabilities_json`/`requires_restart`; template uses legacy `/plugins` & `/updates` links. |

---

## 3. Reusable Components for Phase 4

- `src/enterprise/plugin-validator.ts` — `ComplianceViolation` / remediation structure, SemVer & ID validation, `PROHIBITED_PATTERNS` baseline.
- `src/enterprise/plugin-sdk.ts` — `MANDATORY_CMS_SERVICES`, `registerPluginCapabilities()` (blocks `platform:*`), `setPluginOperationsStatus()`, quota/usage metering & analytics emission.
- `src/updater/zip-validator.ts` & `src/updater/crypto.ts` & `src/updater/trust-store.ts` — reuse archive validation & Ed25519 signature trust patterns (with a **separate** plugin publisher trust store).
- Existing DB tables: `plugins`, `plugin_compliance_reports`, `permissions`, `api_operations`, `public_content_declarations`.
- `views/enterprise/plugins.njk` — 9-tab UI shell (Overview, Installed, Catalog, Upload, Details, API, Compliance, Updates, Activity).

---

## 4. Required New Components for Phase 4

1. **Separate Publisher Trust Store** (`trusted_plugin_publishers` table + Ed25519 key rotation/revocation, strictly separated from CMS core release keys).
2. **Signed Compiled ZIP Pipeline** (`plugin.json`, `dist/index.js`, `views/`, `assets/`, `migrations/`, `checksums.json`, `signature.json`) with size/file-count/path/symlink/duplicate-entry validation and fail-closed verification.
3. **Persistent Storage Layout** under `shared/plugins/installed/<pluginId>/releases/<version>/` with `current.json` atomic pointer, staging, backups, and logs (outside CMS core releases and public webroot).
4. **Versioned Plugin SDK & Execution Boundary** exposing tenant context, user/permissions, scoped DB access, settings, media, storage, comms, jobs, audit, nav, API, events, cache, health checks — restricted to explicitly trusted signed publishers in-process (clearly documented trust boundary) or isolated worker process.
5. **Conditional Lazy Loading** — load metadata at boot; lazy-load routes/services/events/jobs/assets on demand; zero runtime execution for disabled plugins.
6. **Per-Tenant Assignment (`tenant_plugins`)** + RBAC gating on `/app/:pluginId`.
7. **Plugin-Scoped Migration Runner** with table namespace enforcement, checksum tracking, MariaDB DDL caveats, and explicit rollback plan.
8. **Failure Recovery & Quarantine** — startup health checks, safe-boot disabling faulty plugins, independent plugin rollback.
9. **Reference Plugin Demo (`v1.0.0` + `v1.0.1`)** proving full upload -> verify -> install -> activate -> use -> update -> rollback -> uninstall cycle without modifying CMS core.
