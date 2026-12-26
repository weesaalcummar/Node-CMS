# Backup & Restore

BasketHunt Enterprise CMS includes a pure Node.js backup and restore service (`src/updater/backup-service.ts`) that does not rely on external `mysqldump` or `mariadb-dump` binaries.

## What Each Backup Contains

Stored privately in `shared/backups/` (or `private/backups/`, mode `0600`, never served over HTTP):
- `backup-manifest.json` — Backup ID, CMS version, timestamp, and SHA-256 digests of internal payloads
- `database-dump.json` — Complete database schema DDL (`SHOW CREATE TABLE` / `sqlite_master`) and all table rows
- `config-snapshot.json` — Snapshot of `config/app.json`

Archive SHA-256 checksums are stored in the `backups` table and verified immediately after archive creation and before restoration.

## Automatic vs Manual Backups

- **Pre-update backup (mandatory):** Created and verified before staging or migrating any update. If backup creation or verification fails, the update is aborted immediately.
- **Manual backup:** Available anytime from the **Create Backup** button in the Update Center.
- **Retention policy:** Configured via **Essential Settings → Backup Retention Count** (minimum 2, default 5).

## Restoration

From the Update Center, click **Rollback** next to a verified backup and re-enter your Super Admin password. The service verifies the SHA-256 checksum, drops tables added after the backup, restores schema and rows, restores config snapshot, switches `current-release.json` back, checks DB health, and preserves the active admin session.
