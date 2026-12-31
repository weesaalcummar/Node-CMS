# Backup Administration UI & Scheduled Backups (Phase 5.4A)

- **`views/updates/index.njk`:** Added full browser controls backed by Phase 5.4 routes:
  - Backup category selector (`complete`, `database`, `config`, `media`, `plugins`)
  - Optional AES-256-GCM encryption checkbox
  - Per-backup **Verify**, **Download**, **Pin/Unpin**, **Restore**, and **Delete** controls
  - Actual storage consumption summary (count, used bytes, free bytes)
  - **Scheduled Backup Policy** card (enabled toggle, hourly/daily/weekly frequency, category, encrypt, retention keep count, next/last run timestamps)
- **`src/updater/backup-service.ts` + `src/updater/auto-update-scheduler.ts`:** Persistent `backup-schedule.json`, automatic catch-up execution via `runScheduledBackupIfDue()`, overlap guard, and retention pruning preserving pinned backups.
- **`src/updater/updater-routes.ts`:** Added `POST /updates/backups/schedule` and passed `backupStorage`, `backupSchedule`, and parsed metadata (`category`, `encrypted`, `isProtected`) to the view.
