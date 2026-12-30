# Disaster Recovery Runbook (Phase 5.4)

1. **Application Fails to Boot After Update**
   - `bootstrap/supervisor.mjs` automatically detects startup failure, restores `current-release.json` to the previous release, reconciles updater-owned maintenance markers, and restarts the previous release.
2. **Manual Backup Restoration via UI**
   - Open **Super Admin → Update Center → Backups**.
   - Click **Verify** to confirm SHA-256 and manifest integrity.
   - Click **Restore**, enter your Super Admin password to reauthenticate.
   - The CMS automatically creates a pre-restore safety backup before applying the selected snapshot.
3. **Encrypted Backup Key Recovery**
   - Store a secure offline copy of `private/config/backup-key.hex` (or `BH_BACKUP_ENCRYPTION_KEY`) separately from backup archives.
   - Losing the encryption key renders AES-256-GCM encrypted backup payloads unrecoverable.
4. **Log Preservation**
   - `log/stderr.log` is never truncated during startup, restart, update, or rollback; if deleted, `app.cjs` and `bootstrap/supervisor.mjs` recreate it automatically on boot.
