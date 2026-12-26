# Update Package Specification (Format v1)

## Archive Layout

```
baskethunt-cms-<version>.zip
├── manifest.json       # Package metadata, compatibility, and SHA-256 bindings
├── manifest.sig        # Detached base64 Ed25519 signature of manifest.json bytes
├── checksums.json      # SHA-256 hex digests for every file in release/, migrations/, changelog.md
├── changelog.md        # Human-readable release notes
├── release/            # Complete deployable application release
│   ├── dist/
│   ├── views/
│   ├── public/
│   └── release.json
└── migrations/         # Optional declarative JSON migration files (*.migration.json)
```

## Security Rules Enforced

- Only allowlisted top-level entries are permitted (`manifest.json`, `manifest.sig`, `checksums.json`, `changelog.md`, `release`, `migrations`).
- Path traversal (`../`), absolute paths, Windows drive letters, backslashes, null bytes, symlinks, duplicate entries, and protected paths (`.env`, `private/config`, `shared/`, `*.pem`, `*.key`) are rejected.
- Upload limit: 150 MB. Extracted limit: 450 MB. Entry limit: 15,000 files. Compression ratio bomb protection: >50x on entries >1 MB.
- `manifest.sig` is verified with Ed25519 **before** any payload file is trusted.
- `manifest.json` includes `checksumsSha256` (exact SHA-256 of `checksums.json`) and optional `migrationsSha256` (SHA-256 of sorted migration path:digest lines). Every extracted file must match `checksums.json`; unlisted files are rejected.
- No arbitrary shell commands or uploaded JS migration scripts are executed during installation. Migrations use declarative JSON arrays of SQL statements (`mariadbUp`, `mariadbDown`, `sqliteUp`, `sqliteDown`) with `{{prefix}}` token substitution.
