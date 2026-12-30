# BasketHunt Enterprise CMS — Plugin SDK v1.0

Compiled BasketHunt plugins extend the CMS without modifying CMS core source files and are installed through **Super Admin → Plugin Center → Upload Plugin**.

## Security & Trust Model

> **Important:** In-process JavaScript execution inside the CMS Node.js runtime is **not** a security sandbox.

- Every compiled plugin package MUST be signed with an **Ed25519** publisher key that is explicitly active in `trusted_plugin_publishers`.
- On **upload** (staging), the CMS verifies ZIP safety, `plugin.json` schema, Ed25519 signature over `checksums.json`, and 100% per-file SHA-256 checksums. No plugin code executes during upload or preview.
- On **every application startup**, the runtime (`src/enterprise/plugin-runtime.ts`) re-verifies the publisher key is still `active` and re-checks the entry point SHA-256 before importing `dist/index.js`.
- If a plugin fails verification or throws during `register(sdk)`, it is quarantined (`status='failed'`) so the CMS continues booting cleanly.
- Set `BH_SAFE_MODE=true` to boot the CMS with all compiled plugins bypassed for emergency recovery.

## Standard Compiled ZIP Package Layout

```text
baskethunt-demo-plugin-v1.0.0.zip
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
  // 1. Register menus (rendered automatically in the 200px sidebar when active)
  sdk.registerMenu({
    label: 'My App',
    path: `/app/${sdk.pluginId}`,
    scope: 'both', // 'super_admin' | 'tenant_admin' | 'both'
  });

  // 2. Register routes strictly confined to /app/<pluginId>* or /api/v1/plugins/<pluginId>*
  sdk.registerRoute('GET', `/app/${sdk.pluginId}`, async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    return sdk.renderPage(reply, 'My App', '<div class="card">Hello from plugin!</div>');
  });

  // 3. Use plugin-prefixed tenant-scoped tables
  const tableName = sdk.table('items'); // -> <prefix>plg_<plugin>_items
}
```

## Allowed SDK Surface (`PluginSdkContext`)

| Property | Purpose |
| --- | --- |
| `sdkVersion` | `'1.0'` |
| `pluginId` / `version` | Verified plugin ID and active version |
| `db()` | DatabaseAdapter (MariaDB 10.11 / MySQL 8.0 / SQLite) |
| `table(shortName)` | Returns safe namespaced table name (`plg_<plugin>_<shortName>`) |
| `requireAuth(req, reply)` | Enforces authenticated CMS session |
| `requireCsrf(req, token)` | Enforces CSRF token validation |
| `resolveTenant(req)` | Resolves authorized active tenant |
| `registerRoute(method, path, handler)` | Registers route strictly under `/app/<pluginId>` or `/api/v1/plugins/<pluginId>` |
| `registerMenu({ label, path, scope })` | Adds sidebar link without modifying CMS templates |
| `renderPage(reply, title, bodyHtml)` | Sends styled HTML response with plugin version badge |
| `logger` / `audit` | CMS structured logger and audit trail |

## Building & Signing Locally

See `tools/plugin-starter/` for a minimal starter template and `tools/demo-plugin/build-demo-plugins.mjs` for an automated packager/signer script. Never commit private Ed25519 signing keys to source control.
