# BasketHunt Enterprise CMS — Plugin SDK v1.0 (Phase 4C Hardened)

Compiled BasketHunt plugins extend the CMS without modifying CMS core source files and are installed through **Super Admin → Plugin Center → Upload Plugin**.

## Security & Trust Model

> **Important:** In-process JavaScript execution inside the CMS Node.js runtime is **not** a security sandbox. Signatures, `worker_threads`, `node:vm`, and ordinary child processes alone do not sandbox untrusted code.

- Every compiled plugin package MUST be signed with an **Ed25519** publisher key that is explicitly `active` in `trusted_plugin_publishers` (completely separate from CMS core release signing keys).
- On **upload** (staging), the CMS verifies ZIP safety, `plugin.json` schema, reserved namespaces, dependencies, Ed25519 signature over raw `checksums.json` bytes, and 100% per-file SHA-256 checksums. Zero plugin code executes during upload or preview.
- On **every application startup**, `src/enterprise/plugin-runtime.ts` calls `verifyInstalledPackage()` which re-verifies the publisher key is still `active`, rejects symlinks, rejects unlisted/missing files, and verifies SHA-256 of **every** file inside the installed release directory before importing `dist/index.js`.
- If verification fails, a dependency is missing/cyclic, or `register(sdk)` throws or exceeds `BH_PLUGIN_INIT_TIMEOUT_MS` (default `5000ms`), the plugin is quarantined (`status='failed'`) so the CMS continues booting cleanly.
- Set `BH_SAFE_MODE=true` to boot with all compiled plugins bypassed and recover via **Super Admin → Plugin Center** (`Reverify All` / `Disable All Plugins`).

## Standard Compiled ZIP Package Layout

```text
my-plugin-v1.0.0.zip
├── plugin.json          # Strict manifest validated by PluginManifestSchema
├── checksums.json       # SHA-256 map of every package file (except signature.json)
├── signature.json       # Ed25519 signature over raw checksums.json bytes
├── dist/
│   └── index.js         # Production ESM entry point exporting register(sdk)
├── views/               # Optional templates
├── assets/              # Optional static assets
├── migrations/          # Optional plugin migration files
├── translations/        # Optional localization files
├── README.md            # Optional documentation
└── CHANGELOG.md         # Optional release notes
```

## Entry Point Contract (`dist/index.js`)

```js
export async function register(sdk) {
  // Register menus (rendered automatically in the 200px sidebar when active)
  sdk.registerMenu({
    label: 'My App',
    path: `/app/${sdk.pluginId}`,
    scope: 'both', // 'super_admin' | 'tenant_admin' | 'both'
  });

  // Register cleanup hooks executed on graceful shutdown
  sdk.onCleanup(async () => {
    // clear timers, close handles
  });

  // Routes are confined to /app/<pluginId>* or /api/v1/plugins/<pluginId>*
  // and automatically enforce active global status + tenant enablement server-side.
  sdk.registerRoute('GET', `/app/${sdk.pluginId}`, async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    return sdk.renderPage(reply, 'My App', '<div class="card">Hello from plugin!</div>');
  });

  // Plugin-prefixed tenant-scoped table name
  const tableName = sdk.table('items'); // -> <prefix>plg_<plugin>_items
}
```

## Allowed SDK Surface (`PluginSdkContext`)

| Property | Purpose |
| --- | --- |
| `sdkVersion` | `'1.0'` |
| `pluginId` / `version` | Verified plugin ID and active version |
| `db()` | DatabaseAdapter (MariaDB 10.11 / MySQL 8.0 / SQLite) |
| `table(shortName)` | Safe namespaced table name (`plg_<plugin>_<shortName>`) |
| `requireAuth(req, reply)` | Enforces authenticated CMS session |
| `requireCsrf(req, token)` | Enforces CSRF token validation |
| `resolveTenant(req)` | Resolves authorized active tenant |
| `registerRoute(method, path, handler)` | Registers confined route with automatic active & tenant enforcement |
| `registerMenu({ label, path, scope })` | Adds sidebar link without modifying CMS templates |
| `onCleanup(fn)` | Registers graceful shutdown cleanup callback |
| `renderPage(reply, title, bodyHtml)` | Sends styled HTML response with plugin version badge |
| `logger` / `audit` | CMS structured logger and audit trail |

## Lifecycle, Dependencies & Data Protection

- **Reserved namespaces:** Core IDs (`baskethunt-core`, `super-admin`, `admin`, `api`, `assets`, `cms-assets`, `login`, `logout`, `install`, `updates`, `plugins`, `health`, `livez`, `readyz`, `media`, `tenants`, `context`, `modules`) are rejected.
- **Dependencies:** Declared in `plugin.json` under `dependencies: { "other-plugin": "^1.0.0" }`. Active plugins initialize topologically; cyclic or missing dependencies are quarantined. Active dependents block deactivation and uninstallation.
- **Permission Diff on Upgrade:** When updating an installed plugin, newly requested permissions are highlighted and require explicit administrator confirmation (`confirm_new_permissions=yes`).
- **Durable Operation Locks:** Install, activate, deactivate, rollback, and uninstall record locks in `plugin_operations` preventing concurrent duplicate mutations. Stale locks older than 5 minutes are automatically marked `interrupted`.
- **Data Retention:** Deactivation and uninstallation preserve `plg_*` tables and `plugin_migrations` by default. Permanent deletion requires `purgePluginData()` with the exact confirmation phrase `DELETE <pluginId>`.

## Independent Repository CI Strategy

External plugin repositories can independently build and validate packages in GitHub Actions:
1. Compile ESM output into `dist/index.js` (no dev deps required at runtime).
2. Validate `plugin.json` against SemVer & `PluginManifestSchema` rules.
3. Generate `checksums.json` (SHA-256 of every file except `signature.json` and `checksums.json`).
4. Sign raw `checksums.json` bytes with the repository's Ed25519 private key stored in **GitHub Actions Secrets** (never committed).
5. Package into `<pluginId>-v<version>.zip` and test upload/install/activate against a matrix of compatible CMS versions.
