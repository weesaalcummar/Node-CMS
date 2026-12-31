# Update Center Audit (Phase 5.4)

## Existing Architecture Reused
- `src/updater/update-engine.ts` — Signed manual ZIP inspection, staging, SHA-256 checksums, compatibility evaluation, exclusive update locking, rollback.
- `src/updater/git-release-service.ts` — GitHub release discovery, staging, activation, rollback, policy & schedule persistence.
- `src/updater/activation-queue.ts` — Queued activation & maintenance recovery orchestration.
- `src/updater/auto-update-scheduler.ts` — Background 5-minute scheduler (now enhanced to recheck plugin compatibility before both scheduled & automatic activations).
- `src/updater/backup-service.ts` — Pure Node.js backup & restore (now enhanced with categories, AES-256-GCM authenticated encryption, pinned/protected backups, storage usage telemetry, delete guard, and `preserveBackups` snapshot safety).
- `src/updater/crypto.ts` — Ed25519 signature verification & key parsing.
- `bootstrap/supervisor.mjs` — Application-specific reload & automatic startup rollback.

## Real Defects Identified & Fixed in Phase 5.4
1. **CI signature check filename mismatch (`.github/workflows/deploy-production.yml`):** Checked for `signature.json` presence instead of running cryptographic Ed25519 + checksum verification. Replaced with `npm run update:validate -- --zip ... --pub ...` verifying `manifest.json`, `manifest.sig`, `checksums.json`, and every file digest.
2. **Scheduled update plugin compatibility gap (`src/updater/auto-update-scheduler.ts`):** Scheduled and auto-install activations now recheck `checkCmsCompatibility()` immediately before executing `activateRelease()`.
3. **Backup self-erasure during restore (`src/updater/backup-service.ts`):** Restoring a backup previously wiped the `backups` table back to the snapshot before the backup's own row was inserted. Added `preserveBackups` (default `true`) so the restored backup remains registered and verifiable.
4. **Backup route password failure response (`src/updater/updater-routes.ts`):** Changed `POST /updates/backups/:backupId/restore` invalid-password response to explicit HTTP `403` JSON instead of `reply.code(403).redirect(...)`.
