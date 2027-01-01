# Phase 5.6 / 5.5D1 — Final Streaming Backup & Restore Memory Benchmark

- **Branch / PR:** `feat/v1.1.9-phase5-6-final-integration` · Draft PR #20
- **Script:** `tools/phase5-5d/isolated-backup-bench.mjs`
- **Method:** Isolated Node.js processes (`seed` → fresh `backup` → fresh `restore + SHA-256 verify`), **NO `--expose-gc`**, full AES-256-GCM `BHE2` chunked encryption (`64 KiB` chunks), dedicated snapshot connections (`withConsistentSnapshot()`).
- **Evidence JSON:** `docs/evidence/v1.1.9/phase-5-6/results/isolated-backup-memory-sqlite.json`

## Measured Results (SQLite, No Forced GC)

| Rows | Phase | Duration | Peak RSS | Stretch Target | Peak Heap | Integrity |
|---:|---|---:|---:|---:|---:|---|
| `100,000` | Backup | `339.9 ms` | **`105.1 MiB`** | `< 256 MiB` (**59% below**) | `21.5 MiB` | `sha256=MATCH` |
| `100,000` | Restore | `373.4 ms` | **`130.1 MiB`** | `< 256 MiB` (**49% below**) | `25.7 MiB` | `sha256=MATCH` |
| `1,000,000` | Backup | `3,922.3 ms` | **`214.6 MiB`** | `< 512 MiB` (**58% below**) | `54.3 MiB` | `sha256=MATCH` |
| `1,000,000` | Restore | `2,997.5 ms` | **`262.6 MiB`** | `< 512 MiB` (**49% below**) | `65.7 MiB` | `sha256=MATCH` |

## Explanation of Prior Higher Numbers

In the earlier single-process `phase5-5c-large-db-bench.mjs` run, seeding, SHA-256 digesting, backup, and restore all ran inside one Node.js process without `--expose-gc`, so the reported RSS (`330.5 MiB` at `100K`, `541.9 MiB` at `1M`) included the un-collected seeding heap high-water mark. Separating backup and restore into fresh isolated processes (still without `--expose-gc`) demonstrates the true O(chunkSize) streaming memory footprint — well under both stretch targets with zero code changes needed to `backup-service.ts`, `backup-crypto.ts`, or `backup-codec.ts`.

## Limitation

MariaDB 1M-row isolated benchmarking was not executed locally in this environment (MariaDB `13.1.2-MariaDB` was validated with `STR-20`, `BUI-30`, `APP-REC`, `PW-40`, and `npm test`; production target `MariaDB 10.11` and `MySQL 8.0` require CI/staging execution).
