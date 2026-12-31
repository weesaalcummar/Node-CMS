# Large Database Backup & Restore Benchmark (Phase 5.4A)

Script: `tests/e2e/large-db-backup-bench.mjs`  
CI Run: https://github.com/weesaalcummar/Node-CMS/actions/runs/52873623931 (SQLite job, Node 26)

| Target Rows | Actual Before | Actual After | DB Size | Archive Size | Backup Time | Restore Time | Peak RSS | Integrity |
|---|---|---|---|---|---|---|---|---|
| 1,000 | 1,001 | 1,001 | 802,816 B | 23,960 B | 34 ms | 2,560 ms | 125.6 MiB | PASS |
| 10,000 | 10,001 | 10,001 | 2,711,552 B | 108,403 B | 46 ms | 13,768 ms | 195.0 MiB | PASS |

**Maximum verified dataset:** `10,000` rows (`10,001` actual including initial audit row). 100k/1M rows were not executed in CI; streaming JSON export remains deferred.
