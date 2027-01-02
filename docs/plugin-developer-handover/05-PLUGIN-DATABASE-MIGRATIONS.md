# Plugin Database Migrations

Use `sdk.db()` and `sdk.table(shortName)` for prefixed isolation. Keep all migrations idempotent (`CREATE TABLE IF NOT EXISTS`) across MariaDB 10.11+, MySQL 8.0+, and SQLite.
