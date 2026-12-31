# Phase 5.5D — Database Performance & Query Plan Audit

Audit script: `tools/phase5-5d/db-query-plan-audit.mjs`  
SQLite query plans: [db-query-plans-sqlite.json](./db-query-plans-sqlite.json)  
MariaDB 10.11 & MySQL 8.0 query plans: executed in `.github/workflows/security-performance-validation.yml`.

## Existing Connection Pool Configuration (`src/database/mariadb-adapter.ts`)

- `connectionLimit`: `BH_DB_POOL_SIZE` (default `16`, clamped `2..100`)
- `queueLimit`: `BH_DB_QUEUE_LIMIT` (default `100`, clamped `0..500`)
- `connectTimeout`: `BH_DB_CONNECT_TIMEOUT_MS` (default `8000ms`, clamped `1000..30000ms`)
- `enableKeepAlive: true`, `keepAliveInitialDelay: 10000`
- `multipleStatements: false` (SQL injection defense)
- Connection release enforced via `try { ... } finally { releaseOnce(); }` in `withTransaction()`.

## Hot-Path Query Plans (SQLite Synthetic Dataset)

All 6 audited hot-path queries use dedicated indexes (zero full-table scans):

| Query | Index Used | Full Table Scan? |
| --- | --- | --- |
| `session_lookup` | `sqlite_autoindex_bh_sessions_1` + `INTEGER PRIMARY KEY` | No |
| `login_rate_limit_email` | `idx_login_attempts_email_time (email, attempted_at)` | No |
| `login_rate_limit_ip` | `idx_login_attempts_ip_time (ip_address, attempted_at)` | No |
| `audit_recent_by_event` | `idx_audit_event_id (event_type, id)` | No |
| `background_jobs_poll` | `idx_jobs_poll_due (status, scheduled_for, priority, id)` | No |
| `cache_expiration_sweep` | `idx_cache_expires (expires_at)` | No |

Note: `background_jobs_poll` uses a `TEMP B-TREE FOR ORDER BY` because `ORDER BY priority DESC, id ASC` differs in sort direction from the index column order; this operates only on the filtered due-job subset and is acceptable without destructive migration changes.

No database adapter files were modified in Phase 5.5D to avoid conflicts with Phase 5.5C streaming backup work.
