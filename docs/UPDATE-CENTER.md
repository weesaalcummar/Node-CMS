# Update Center

The Update Center is the permanent core upgrade mechanism of BasketHunt Enterprise CMS.

## Update Workflow

1. Sign in as Super Admin and open **Update Center** (`/updates`).
2. Drag and drop (or select) a signed `.zip` update package (e.g. `baskethunt-cms-1.0.1.zip`).
3. Click **Verify & Stage Package**. The server streams the archive to private temporary storage, validates archive safety, verifies the detached Ed25519 signature over `manifest.json`, binds and checks SHA-256 checksums for every file and migration, validates semantic version compatibility, and checks disk space.
4. Review package metadata, compatibility results, and release notes.
5. Check the explicit confirmation box, re-enter your Super Admin password, and click **Install Update**.
6. A persistent job runs outside the HTTP request lifetime while HTMX polls `/updates/jobs/:jobId/status` every 750ms:
   - Acquires exclusive `update.lock`
   - Enables controlled maintenance mode
   - Creates and checksum-verifies a recoverable backup
   - Extracts the new release into isolated `releases/<version>/`
   - Runs declarative forward migrations via `MigrationEngine`
   - Switches `current-release.json` atomically
   - Verifies database health checks
   - Commits new version, records history & audit log, prunes old backups, exits maintenance mode, and signals graceful supervisor reload
7. On any critical failure, the engine automatically restores the previous release pointer, restores the pre-update database backup if migrations ran, records diagnostic logs, and exits maintenance mode.

## Rollback

From **Verified Backups & Rollback**, click **Rollback**, re-enter your Super Admin password, and confirm. Database schema/data, config snapshot, and `current-release.json` are restored while preserving your active session.
