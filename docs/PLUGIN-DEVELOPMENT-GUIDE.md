# BasketHunt Enterprise CMS — Plugin Development Guide

## 1. Required ZIP Structure
Only compiled JavaScript (ESM) is packaged — **no `npm install` or compilation runs on the server**.

```text
my-plugin-v1.0.0.zip
├── plugin.json          # Required manifest (schemaVersion: "1.0")
├── dist/
│   └── index.js         # Required ESM entry point exporting register(sdk)
├── views/               # Optional
├── assets/              # Optional
├── migrations/          # Optional (.js / .mjs exporting up(ctx))
├── translations/        # Optional
├── README.md            # Optional
├── CHANGELOG.md         # Optional
├── checksums.json       # Optional SHA-256 map (verified when present)
└── signature.json       # Optional Ed25519 signature (verified when key trusted)
```

> **Note:** Signing keys and Trusted Publisher registration are **optional** (WordPress-style ZIP upload). ZIP security rules remain strictly enforced (no `..` path traversal, no symlinks, only allowed top-level entries).

## 2. `plugin.json` Manifest Example
```json
{
  "schemaVersion": "1.0",
  "pluginId": "my-plugin",
  "name": "My Plugin",
  "version": "1.0.0",
  "publisherId": "my-org",
  "description": "Short description of the plugin.",
  "entryPoint": "dist/index.js",
  "adminMount": "my-plugin",
  "minCmsVersion": "2.0.0",
  "sdkVersion": ">=1.0.0",
  "nodeVersion": ">=20.0.0",
  "permissions": ["my-plugin:read", "my-plugin:write"],
  "dependencies": {},
  "tenantScope": "both",
  "menus": [
    {
      "label": "Overview",
      "path": "/admin/my-plugin",
      "scope": "tenant_admin",
      "activeNav": "my-plugin-overview",
      "icon": "layers",
      "order": 10,
      "permission": "my-plugin:read"
    }
  ]
}
```

## 3. Native Admin Integration (Recommended)
Always use `sdk.registerAdminRoute()`, `sdk.registerMenuGroup()`, and `sdk.renderAdminView()` so your plugin renders inside the **native CMS sidebar, topbar, tenant switcher, and footer**. Never build your own admin layout, sidebar, or header.

All plugin menu groups appear **above** `Application Admin` in the `/admin` sidebar automatically.

## 4. Database Portability
BasketHunt Enterprise CMS runs on **MariaDB 10.11+**, **MySQL 8.0+**, and **SQLite**:
- Always use `sdk.table('short_name')` so tables are isolated and prefixed.
- Never use `GREATEST()`/`LEAST()` without handling SQLite (use `MAX(a, b)` / JS fallback) or dialect-specific syntax without checking `sdk.db().driver`.
- Keep all migrations idempotent (`CREATE TABLE IF NOT EXISTS`).
