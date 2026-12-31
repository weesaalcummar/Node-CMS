# BasketHunt Enterprise CMS — Plugin Development Readiness

**Status:** **READY FOR INDEPENDENT PLUGIN DEVELOPMENT**  
**CMS Baseline Version:** `v1.1.8` (Target Release: `v1.1.9`)  
**Plugin SDK Version:** `1.0` (Stable, Frozen Public Interface)  
**Starter Template:** `tools/plugin-starter/` (includes standalone GitHub Actions CI `validate-plugin.yml`)  
**Full SDK Reference:** [docs/PLUGIN-SDK.md](./PLUGIN-SDK.md)

---

## 1. Quick Answer for Plugin Teams
You can start building independent BasketHunt business applications **immediately** without modifying CMS core files. The Plugin SDK v1.0 contract, Ed25519 package format, role-based permission matrix, tenant isolation rules, and lifecycle engine are stable and verified across **Node.js 24/26**, **MariaDB 10.11**, **MySQL 8.0**, and **SQLite** (150/150 browser/DB executions passing).

## 2. Package Format & Signing (Zero `npm install` on Customer Server)
Compile your plugin to standalone ESM JavaScript (`dist/index.js`) and package as `<pluginId>-v<version>.zip`:
- `plugin.json` — Validated by `PluginManifestSchema` (`schemaVersion: "1.0"`, `pluginId`, `name`, `version`, `publisherId`, `entryPoint: "dist/index.js"`, `minCmsVersion`, optional `maxCmsVersion`, `nodeVersion`, `permissions`, optional `dependencies`).
- `checksums.json` — SHA-256 hex digest of every packaged file except `signature.json` and `checksums.json`.
- `signature.json` — Detached **Ed25519** signature over the raw `checksums.json` bytes (signed with the publisher's private key in CI Secrets; public key registered in **Super Admin → Plugin Center → Trusted Publishers**).
- `dist/index.js` — Exports `export async function register(sdk)`.
- Optional: `views/`, `assets/`, `migrations/`, `translations/`, `README.md`, `CHANGELOG.md`.

> **Trust Model:** In-process JavaScript is **not** an OS security sandbox. Only explicitly trusted, Ed25519-signed first-party/approved publisher packages are executed.

## 3. Core SDK Interfaces (`PluginSdkContext`)
- `sdk.pluginId`, `sdk.version`, `sdk.sdkVersion` (`'1.0'`)
- `sdk.registerRoute(method, path, handler)` — Confined strictly to `/app/<pluginId>*` and `/api/v1/plugins/<pluginId>*`. Automatically enforces global active status and tenant enablement.
- `sdk.registerMenu({ label, path, scope })` — Registers in the approved `200px` sidebar (`scope: 'super_admin' | 'tenant_admin' | 'both'`).
- `sdk.db()` — Shared `DatabaseAdapter` (MariaDB 10.11 / MySQL 8.0 / SQLite compatible).
- `sdk.table(shortName)` — Returns namespaced table name `<prefix>plg_<plugin>_<shortName>`.
- `sdk.resolveTenant(req)` / `sdk.requireAuth(req, reply)` / `sdk.requireCsrf(req, token)`
- `sdk.hasPermission(req, perm)` / `sdk.requirePermission(req, reply, perm)` — Deny-by-default granular role-based permissions managed in **Plugin Center → Permissions** (no restart required after changes).
- `sdk.renderPage(reply, title, bodyHtml)` — Renders inside the CMS admin layout.
- `sdk.onCleanup(fn)` — Runs on graceful reload/shutdown.
- `sdk.logger` / `sdk.audit` — Structured logging and audit trail.

## 4. Database, Migrations & Tenant Isolation Rules
- Always prefix every plugin table with `sdk.table('<name>')` and include `tenant_id` on every tenant-owned table.
- Track plugin migrations in `plugin_migrations` (never mutate CMS core tables).
- Keep all SQL compatible with MariaDB 10.11, MySQL 8.0, and SQLite (parameterized `?` placeholders only).
- Do not reserve `platform:*` permission prefixes or core route namespaces (`admin`, `api`, `assets`, `cms-assets`, `login`, `logout`, `install`, `updates`, `plugins`, `health`, `livez`, `readyz`, `media`, `tenants`, `context`, `modules`).

## 5. Lifecycle & CMS Update Safety
- Deactivation and uninstallation preserve `plg_*` tables and `plugin_migrations` by default. Permanent purge requires exact phrase `DELETE <pluginId>`.
- Core CMS updates check `minCmsVersion` / `maxCmsVersion` before activation (`checkCmsCompatibility()`) in the UI, `POST /updates/git/activate`, and `AutoUpdateScheduler`.
- Plugin storage lives strictly outside replaceable CMS release directories (`private/plugins/` or `shared/plugins/`).
- Set `BH_SAFE_MODE=true` to bypass all compiled plugins during emergency recovery.
