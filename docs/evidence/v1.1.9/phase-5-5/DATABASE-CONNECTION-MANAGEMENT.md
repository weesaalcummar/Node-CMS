# Database Connection Management Audit (Phase 5.5)

Source: `src/database/mariadb-adapter.ts`

- Reusable bounded `mysql2/promise` connection pool (no new connection per HTTP request).
- Configurable via environment variables with safe clamped bounds:
  - `connectionLimit`: default `16` (clamped `2–100`)
  - `queueLimit`: default `100` (clamped `0–500`)
  - `connectTimeout`: default `8000 ms` (clamped `1000–30000 ms`)
- Graceful pool shutdown on `SIGTERM` / `SIGINT` and supervisor reload.
- Concurrent transaction isolation and atomic job-claim fencing verified across live MariaDB 10.11 & MySQL 8.0 in `validate-db.yml`.
- SQLite uses single-file WAL-compatible adapter strictly for local dev/preview/testing (`BH_ALLOW_SQLITE_TEST=true`).
