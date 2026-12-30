# BasketHunt Enterprise CMS — Compiled Plugin Architecture (Phase 4 Foundation)

## Overview

BasketHunt Enterprise CMS supports **signed, compiled ZIP plugin packages** managed through the Plugin Center (`src/enterprise/plugin-package-service.ts`) and persisted outside CMS core releases.

## Package Structure

```text
baskethunt-demo-plugin-v1.0.0.zip
├── plugin.json        # Strictly validated manifest (schemaVersion "1.0")
├── dist/
│   └── index.js       # Pre-compiled production JavaScript entry point
├── checksums.json     # SHA-256 map covering every distributed file
└── signature.json     # Ed25519 signature envelope over checksums.json
```

## Persistent Storage Layout (Outside CMS Core Releases)

```text
<sharedRoot>/plugins/
├── installed/
│   └── <pluginId>/
│       ├── releases/
│       │   ├── 1.0.0/
│       │   └── 1.0.1/
│       └── current.json
├── staging/
├── backups/
└── logs/
```

Because installed plugins live under `<sharedRoot>/plugins/`, CMS core updates and rollbacks preserve all installed plugin releases, configuration, and `tenant_plugins` assignments.

## Database Tables (Migration `0011_plugin_center_foundation`)

- **`trusted_plugin_publishers`** — Dedicated Ed25519 public-key trust store for plugin publishers, **strictly separated** from CMS core release signing keys (`trusted_update_keys`). Supports key revocation (`status = 'revoked'`).
- **`tenant_plugins`** — Per-tenant plugin enablement and configuration (`UNIQUE(tenant_id, plugin_id)`).
- **`plugin_install_history`** — Immutable audit trail of every `install`, `update`, `activate`, `deactivate`, `rollback`, and `uninstall` action.

## Execution Trust Model & Security Boundaries

> **IMPORTANT:** In-process JavaScript execution inside the main Node.js process is **NOT** a security sandbox.

Therefore, Phase 4 enforces the following hard rules:
1. **Explicit Publisher Trust (Fail Closed):** Only packages carrying a valid Ed25519 `signature.json` over `checksums.json`, signed by an **active** key in `trusted_plugin_publishers`, and passing 100% per-file SHA-256 verification may be staged or installed.
2. **No Unsigned or Tampered Execution:** Missing `signature.json`, missing `checksums.json`, unlisted files, missing listed files, or mismatched hashes are immediately rejected and staging directories are deleted.
3. **Archive Hardening:** Extraction reuses `extractAndValidateZip()` to block path traversal, absolute paths, symlinks, duplicate entries, and archive bombs.
4. **Reserved Permission Protection:** `plugin.json` rejects any permission beginning with `platform:*`.
5. **No Arbitrary `npm install`:** Packages must ship pre-compiled JavaScript under `dist/`; no server-side `npm install`, build tools, or SSH commands are required.
6. **Private Keys Never Committed:** Publisher private signing keys must stay offline outside the CMS installation, plugin packages, and repository.

## Lifecycle States

`installed` → `pending_restart` → `active` → `disabled` / `failed`

Versioned upgrades write into `releases/<newVersion>/` and update `current.json` atomically while recording `previousVersion`, enabling instant rollback to `releases/<previousVersion>/`.
