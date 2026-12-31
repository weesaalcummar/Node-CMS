# Plugin Migration & Data Recovery Architecture

- **Plugin table isolation**: every plugin table uses the prefix `plg_<safePluginPrefix>_`.
- **Snapshot before mutation**: before running any bundled `migrations/*.js` script during an upgrade, `snapshotPluginTables()` exports DDL (`db.exportSchemaDdl()`) and all rows (`db.dumpTableRows()`).
- **Non-transactional DDL safety (MariaDB 10.11 / MySQL 8.0)**: because DDL statements trigger implicit commits on MySQL/MariaDB, recovery drops any new plugin-prefixed tables created during the failed migration, drops modified tables, recreates original DDL, and reloads original rows with `FOREIGN_KEY_CHECKS = 0` inside a `try/finally` block.
- **No duplicate migrations**: `installStagedPackage()` skips migration filenames already present in the previous version directory when advancing across distinct versions (`fromVersion !== manifest.version`).
- **Actionable failure reporting**: failed upgrades never report false success; they throw an error citing the exact migration failure and confirming automatic restoration of `v<fromVersion>`.
