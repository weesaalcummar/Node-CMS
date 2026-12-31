# Large Database Backup & Restore Benchmark (Phase 5.4A)

Script: `tests/e2e/large-db-backup-bench.mjs`

| Target Rows | Actual Before | Actual After | DB Size | Archive Size | Backup Time | Restore Time | Peak RSS | Integrity |
|---|---|---|---|---|---|---|---|---|
| 1,000 (CI) | 1,001 | 1,001 | 802,816 B | 23,960 B | 34 ms | 2,560 ms | 125.6 MiB | PASS |
| 10,000 (CI) | 10,001 | 10,001 | 2,711,552 B | 108,403 B | 46 ms | 13,768 ms | 195.0 MiB | PASS |
| 100,000 (local) | 100,001 | 100,001 | 22,581,248 B | 941,778 B | 264 ms | 19,265 ms | 564.0 MiB | PASS |

**Maximum verified dataset:** `100,000` rows (`100,001` actual including initial audit row) with **100% row integrity match**. 1,000,000-row streaming JSON export remains deferred.
