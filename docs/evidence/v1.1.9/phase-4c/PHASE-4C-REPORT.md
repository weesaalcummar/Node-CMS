# BasketHunt Enterprise CMS — Phase 4C Completion Report

**Branch:** `feat/v1.1.9-phase4c-plugin-hardening` (stacked on `feat/v1.1.9-phase4b-plugin-runtime` @ `c72991c`)  
**CMS Version:** `1.1.8` (unchanged)  
**Approved Sidebar Width:** `200px` (verified via Playwright)

## 1. Security Hardening Summary
- **Complete Installed Package Integrity (`verifyInstalledPackage`)**: Re-verifies Ed25519 signature over raw `checksums.json` bytes against an `active` row in `trusted_plugin_publishers` (isolated from CMS core release keys), rejects symlinks, rejects unlisted/missing files, and validates SHA-256 of **every** file in the release directory before execution and on manual `Verify` / `Reverify All`.
- **Reserved Namespace Protection (`assertPluginIdAllowed`)**: Blocks core-reserved IDs (`baskethunt-core`, `super-admin`, `admin`, `api`, `assets`, `cms-assets`, `login`, `logout`, `install`, `updates`, `plugins`, `health`, `livez`, `readyz`, `media`, `tenants`, `context`, `modules`).
- **Permission Escalation Gate (`computePermissionDiff`)**: Computes added/removed/unchanged permissions during upgrades and requires explicit `confirm_new_permissions=yes` approval before installing.
- **Explicit Trust Boundary**: In-process JavaScript execution is **not** a security sandbox. Signatures, `worker_threads`, `node:vm`, and ordinary child processes alone do not sandbox untrusted code. Only explicitly trusted, Ed25519-signed publishers are executed.

## 2. Runtime Isolation, Dependencies & Recovery
- **Topological Dependency Initialization (`sortPluginsTopologically`)**: Active plugins initialize in dependency order; missing, SemVer-incompatible, or cyclic dependencies are quarantined cleanly without blocking CMS startup.
- **Active Dependent Protection (`checkDependentsBlockingAction`)**: Blocks deactivation or uninstallation while active plugins depend on the target.
- **Bounded Init Timeout (`BH_PLUGIN_INIT_TIMEOUT_MS`, default `5000ms`)**: Slow or hung `register(sdk)` calls are quarantined cleanly (`status='failed'`).
- **Per-Plugin Metrics**: Tracks `initDurationMs` (observed `2ms` for `baskethunt-demo-plugin` v1.0.1 locally).
- **Lifecycle Cleanup (`sdk.onCleanup`)**: Executes registered cleanup callbacks on Fastify `onClose`.
- **Durable Operation Locks (`plugin_operations` / `withPluginOperationLock`)**: Prevents concurrent duplicate install/activate/deactivate/rollback/uninstall on the same plugin and automatically recovers stale locks (>5 min) as `interrupted`.
- **Safe Mode (`BH_SAFE_MODE=true`)**: Bypasses all compiled plugin execution while keeping Super Admin Plugin Center recovery controls (`Reverify All`, `Disable All Plugins`) fully accessible.

## 3. Tenant Isolation & Data Protection
- **Automatic Route-Level Enforcement**: Every route registered via `sdk.registerRoute(...)` enforces global `status === 'active'` and, for non-Super-Admin sessions, server-side `isPluginEnabledForTenant(tenantId, pluginId)`. Disabled/unassigned tenants receive HTTP `403` even via direct URL.
- **Tenant Assignment Removal**: Added `POST /super-admin/plugins/package/:pluginId/remove-tenant`.
- **Retention & Explicit Purge**: Deactivation and uninstallation preserve `plg_*` tables and `plugin_migrations` by default. `purgePluginData()` requires the exact confirmation phrase `DELETE <pluginId>`.

## 4. Database Migration (`0012_plugin_hardening`)
Backward-compatible, reversible migration verified on SQLite, live MariaDB 10.11, and live MySQL 8.0:
- `plugin_migrations` — versioned plugin migration history & checksums
- `plugin_operations` — durable operation locks & status tracking
- `plugin_permissions` — granular per-tenant role-based plugin permissions

## 5. Scalability Benchmark (`scalability-benchmark.json`)
Measured locally on Node.js (`sqlite-in-memory`):

| Installed Plugins | Enum & Topo Sort (ms) | CMS Compat Check (ms) | Full Ed25519 + SHA-256 Verify All (ms) | RSS (MB) | Heap Used (MB) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 0.05 | 0.04 | 0.03 | 79.14 | 14.58 |
| 1 | 0.16 | 0.10 | 0.48 | 81.50 | 13.37 |
| 10 | 0.90 | 0.66 | 2.63 | 86.19 | 15.65 |
| 25 | 1.41 | 1.20 | 5.57 | 94.27 | 19.07 |

## 6. Genuine Remaining Limitations
- Compiled plugins run **in-process** after Ed25519 + SHA-256 verification; OS-level sandboxing for untrusted third-party code is not implemented.
- Loading/unloading plugin routes still uses an **application-specific restart** rather than live in-memory route hot-swapping (safer for route/cleanup consistency).
- Full live **OpenLiteSpeed / OLSPanel** production restart verification requires testing on the target hosting server (not simulated locally).
- Granular UI controls for editing per-role `plugin_permissions` rows are backed by the `0012` schema and service layer; full role-matrix UI can follow in a future phase.
