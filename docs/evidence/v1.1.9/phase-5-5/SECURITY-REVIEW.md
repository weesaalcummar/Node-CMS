# Security Review Summary (Phase 5.5)

- **Authentication:** `scrypt` password hashing, CSRF origin + signed token validation, login rate limiting, HttpOnly/SameSite session cookies, per-installation ownership token (`private/config/install-token.txt`, mode `0600`).
- **Authorization:** Super Admin isolation, Tenant Admin boundaries, custom roles, deny-by-default granular plugin permissions (`src/enterprise/plugin-permissions.ts`), password reauthentication for destructive backup restoration (`POST /updates/backups/:backupId/restore` returns HTTP `403` on bad password).
- **Backup & Secret Protection:** Optional AES-256-GCM authenticated encryption with key stored strictly outside archives (`BH_BACKUP_ENCRYPTION_KEY` or `private/config/backup-key.hex`, mode `0600`), private storage confinement, HTTP `403`/`404` denial on `/log/stderr.log` and `/private/*`.
- **Release & Plugin Integrity:** Ed25519 signature + full SHA-256 checksum verification (`npm run update:validate` in `deploy-production.yml` and `verifyInstalledPackage()` on plugin boot). Separate trust stores for CMS releases and plugins.
- **Dependencies:** `npm audit --omit=dev`: `0 critical`, `0 high`, `5 moderate` transitive (`glob`, `minimatch`).
