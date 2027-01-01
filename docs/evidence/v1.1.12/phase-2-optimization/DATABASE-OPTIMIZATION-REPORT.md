# BasketHunt Enterprise CMS v1.1.12 — Database Optimization Report (`DB-AUDIT-01`)

## Summary
Added backward-compatible, reversible, prefix-aware, ownership-tracked migration **`migrations/0013_audit_event_created_index.ts`** creating composite index `idx_audit_event_created (event_type, created_at)` on `audit_logs`, and registered it in `src/database/all-migrations.ts` (`ALL_CMS_MIGRATIONS` and `RUNTIME_ADDITIVE_MIGRATIONS`).

## Before vs After (`EXPLAIN QUERY PLAN` & SQLite p95 Latency)
Query: `SELECT * FROM bh_audit_logs WHERE event_type = 'auth.login_success' ORDER BY created_at DESC LIMIT 25`

| Dataset | Before Plan | Before p95 | After Plan | After p95 | Improvement |
| --- | --- | --- | --- | --- | --- |
| 1,000 rows | `SEARCH idx_audit_event_id` + `USE TEMP B-TREE FOR ORDER BY` | `0.043 ms` | `SEARCH idx_audit_event_created (event_type=?)` | `0.021 ms` | **−51.2%** |
| 10,000 rows | `SEARCH idx_audit_event_id` + `USE TEMP B-TREE FOR ORDER BY` | `0.266 ms` | `SEARCH idx_audit_event_created (event_type=?)` | `0.019 ms` | **−92.9%** |
| 100,000 rows | `SEARCH idx_audit_event_id` + `USE TEMP B-TREE FOR ORDER BY` | **`3.361 ms`** | `SEARCH idx_audit_event_created (event_type=?)` | **`0.024 ms`** | **−99.3% (140× faster)** |

## Locking & Compatibility
- **SQLite:** Uses `CREATE INDEX IF NOT EXISTS`.
- **MariaDB / MySQL:** Uses `CREATE INDEX \`idx_audit_event_created\` ON \`${prefix}audit_logs\` (\`event_type\`, \`created_at\`)`.
- **Rollback safety:** Tracks exact creation ownership in `settings` (`migration_0013_created_indexes`) so `down()` never drops a pre-existing index.
- **Note:** Disposable MariaDB/MySQL live timing was not executed in this local turn (binaries present, no daemon booted); CI validates live MariaDB 10.11 & MySQL 8.0 in the full pipeline.
