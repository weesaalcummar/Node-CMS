# Backup & Restore Architecture (Phase 5.4)

## Enhancements Implemented
- **Categories:** `database`, `config`, `media`, `plugins`, and `complete` (never bundles `node_modules/`).
- **Authenticated Encryption:** Optional AES-256-GCM (`crypto.createCipheriv`) with a separate 256-bit key (`BH_BACKUP_ENCRYPTION_KEY` or `private/config/backup-key.hex`, mode `0600`) stored outside backup archives.
- **Protection & Retention:** `setBackupProtected()` pins backups; `pruneOldBackups()` skips protected backups; `deleteBackup()` blocks deleting pinned or sole remaining backups.
- **Verification & Telemetry:** `verifyBackupById()` validates SHA-256 and internal manifest; `getStorageUsage()` reports count, total bytes, and free disk bytes.
- **Self-preserving restore:** `restoreBackup()` preserves active `sessions` (optional) and existing `backups` registry rows (`preserveBackups: true` default).
- **Routes (`src/updater/updater-routes.ts`):**
  - `POST /updates/backups/create` (supports `category` and `encrypt`)
  - `POST /updates/backups/:backupId/verify`
  - `GET /updates/backups/:backupId/download` (Super Admin-only, private storage confined)
  - `POST /updates/backups/:backupId/protect`
  - `POST /updates/backups/:backupId/delete`
  - `POST /updates/backups/:backupId/restore` (Super Admin password reauthentication + pre-restore safety backup)
