# Phase 5.5C — Streaming Backup & Restore Architecture (Format v2.0)

- **Branch:** `feat/v1.1.9-phase5-5c-streaming-backups`
- **Base commit (Phase 5.5B):** `609b1c3`
- **Format:** `database-stream.ndjson` (columnar JSON batches) + `backup-manifest.json` + optional `config-snapshot.json`, `media/`, `plugins/`.
- **Encryption:** Chunked streaming AES-256-GCM (`BHE2`) with per-chunk derived IV (`baseNonce XOR chunkIndex`), 64 KiB chunks, and authenticated EOF marker binding total chunk count. Legacy `BHE1` and v1.0 `database-dump.json` remain supported.
- **Database iteration:**
  - SQLite: `node:sqlite` `stmt.iterate()` O(1) memory cursor.
  - MariaDB 10.11 / MySQL 8.0: single-column PK keyset pagination (`WHERE pk > ? ORDER BY pk ASC LIMIT ?`), falling back to bounded `LIMIT/OFFSET` for composite/keyless tables.
- **Restoration:** Streaming `yauzl` extraction into `0o600` staging dir, pre-flight SHA-256 verification before destructive DDL, batched parameterized multi-row `INSERT`s respecting bind-parameter limits (900 SQLite / 16000 MariaDB), explicit transaction chunking, and full Phase 5.5B recovery protections (`restore.lock`, `restore-journal.json`, post-mutation checkpoints).
- **Atomic promotion:** Archives write to `.zip.tmp` and are renamed only after `verifyBackupArchive()` succeeds.
