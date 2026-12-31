# PW-40 — 20 Plugin Recovery Scenarios (`PLG-01` .. `PLG-20`)

Executed across **SQLite**, **MariaDB 10.11**, and **MySQL 8.0** (**60 total executions**).

| ID | Scenario |
|----|----------|
| PLG-01 | Install genuine working signed plugin `v1.0.0` & unrelated plugin |
| PLG-02 | Seed & verify baseline records, settings, permissions & tenant assignments |
| PLG-03 | Verify valid failing Package B passes Ed25519 signature & compatibility verification |
| PLG-04 | Trigger genuine multi-step migration failure (step 1 mutates, step 2 throws) |
| PLG-05 | Verify previous database schema recovered (no partial table or row) |
| PLG-06 | Verify previous working plugin version `v1.0.0` active & operational |
| PLG-07 | Trigger controlled plugin initialization failure (Package C `register()` throws) |
| PLG-08 | Automatically recover to working `v1.0.0` after Package C initialization failure |
| PLG-09 | Trigger controlled activation/health verification failure (Package D `healthCheck()` throws) |
| PLG-10 | Automatically recover to working `v1.0.0` after Package D health check failure |
| PLG-11 | Preserve complete plugin customer records (SHA-256 verified) |
| PLG-12 | Preserve plugin settings and configuration |
| PLG-13 | Preserve permissions and tenant assignments |
| PLG-14 | Preserve unrelated plugin functionality |
| PLG-15 | Preserve existing application logs & media file |
| PLG-16 | Release all failed operation locks |
| PLG-17 | Record accurate failure and recovery history |
| PLG-18 | Successfully install corrected upgrade Package E (same target `v1.0.1`) |
| PLG-19 | Verify corrected plugin functionality & preserved data after reload |
| PLG-20 | Repeat migration failure & recovery without duplicate migrations or corruption |
