# Phase 5.5C — Backup Security Report

- **Encryption:** Chunked streaming AES-256-GCM (`BHE2`) with unique per-chunk IVs and authenticated EOF marker (detects truncation/bit-flips).
- **Key isolation:** Stored separately in `private/config/backup-key.hex` (`0o600`) or `BH_BACKUP_ENCRYPTION_KEY`; never embedded in archives or logs.
- **Integrity:** Incremental SHA-256 verified before archival promotion and again before destructive DDL during restoration.
- **Auth & CSRF:** Super Admin / `platform:update:execute` required, CSRF validated, password reauthentication (`confirm_password`) enforced with `403` rejection on failure.
- **Path confinement:** `resolveConfinedPath()` and explicit `..`/absolute path rejection during archive extraction.
