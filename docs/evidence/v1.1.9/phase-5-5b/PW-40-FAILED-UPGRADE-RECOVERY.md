# Phase 5.5B — PW-40 Failed Plugin Upgrade & Automatic Recovery

**Branch:** `feat/v1.1.9-phase5-5-enterprise-optimization` (Draft PR #17)  
**Test Suite:** `tests/e2e/phase5-5b-plugin-recovery.mjs` (`PLG-01` .. `PLG-20` × 3 DBs = **60 executions**)  
**Workflow:** `.github/workflows/plugin-restore-recovery.yml`

## Production Safeguards Implemented

1. **Exclusive PID-checked plugin operation lock** (`<sharedRoot>/plugins/state/op-<pluginId>.lock`) preventing concurrent mutations and automatically released in `finally`.
2. **Pre-upgrade plugin table snapshotting** (`snapshotPluginTables()` / `restorePluginTables()`) capturing DDL + rows for all `plg_<safePrefix>_*` tables before executing any migration (handles MariaDB & MySQL non-transactional DDL commits).
3. **Durable upgrade journal** (`<sharedRoot>/plugins/state/upgrade-<pluginId>.json`) tracking `opId`, `fromVersion`, `toVersion`, `stage`, `appliedMigrations`, and snapshots.
4. **Automatic migration-failure recovery** inside `PluginPackageService.installStagedPackage()`: restores original schema + rows, drops partially added tables, restores `current.json` to `fromVersion`, releases lock, logs `upgrade_failed_recovered`.
5. **Automatic runtime init / health-check rollback** inside `PluginRuntime.loadSingleCompiledPlugin()`: if `register()` or optional `healthCheck()` throws/times out and `previousVersion` exists on disk, restores `current.json` + DB snapshot, logs `plugin.auto_rollback`, and **immediately reloads the previous working version**.
6. **Same-version retry support**: a corrected Package E (`v1.0.1`) installs cleanly after prior failed `v1.0.1` attempts.
