# Phase 5.5C — Large Database Scalability Benchmark (1K / 10K / 100K / 1M)

Measured in CI run `52949192900` (commit `5050028`, Node.js 26, GitHub Actions `ubuntu-latest`) with full streaming SHA-256 integrity verification before and after restoration.

| Engine | Rows | DB Size (B) | Archive (B) | Backup (ms) | Restore (ms) | Verify (ms) | Peak RSS (MiB) | Peak Heap (MiB) | Integrity |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| sqlite | 1,000 | 774,144 | 34,593 | 68 | 204 | 3 | 143.1 | 36.6 | MATCH |
| sqlite | 10,000 | 2,412,544 | 177,867 | 79 | 279 | 9 | 217 | 63.8 | MATCH |
| sqlite | 100,000 | 19,025,920 | 1,694,687 | 454 | 771 | 53 | 362.5 | 81.3 | MATCH |
| sqlite | 1,000,000 | 187,998,208 | 16,907,892 | 5961 | 8091 | 835 | 373.7 | 91.2 | MATCH |
| mariadb | 1,000 | 2,637,824 | 36,205 | 126 | 216 | 2 | 147.4 | 58.1 | MATCH |
| mariadb | 10,000 | 2,637,824 | 179,575 | 132 | 234 | 5 | 222.1 | 66.2 | MATCH |
| mariadb | 100,000 | 2,637,824 | 1,696,366 | 578 | 1837 | 67 | 310.7 | 121.2 | MATCH |
| mariadb | 1,000,000 | 2,637,824 | 16,909,652 | 4718 | 7637 | 572 | 697.6 | 484 | MATCH |
| mysql | 1,000 | 2,392,064 | 36,420 | 236 | 1953 | 3 | 151.9 | 58.2 | MATCH |
| mysql | 10,000 | 2,392,064 | 179,782 | 240 | 1337 | 7 | 234.3 | 75.7 | MATCH |
| mysql | 100,000 | 2,392,064 | 1,696,589 | 717 | 3198 | 85 | 330.5 | 118.8 | MATCH |
| mysql | 1,000,000 | 2,392,064 | 16,909,795 | 6105 | 23046 | 958 | 797.8 | 614.7 | MATCH |

Historical SQLite 100K baseline: restore `19,265 ms`, peak RSS `564 MiB`.
New SQLite 100K result: restore `771 ms` (**25.0x faster** in CI; `304 ms` locally / **63.4x faster**), peak RSS `362.5 MiB`, peak heap `81.3 MiB`.
New SQLite 1M result: restore `8,091 ms`, peak RSS `373.7 MiB` (**under 512 MiB target**), peak heap `91.2 MiB`.
Note: MariaDB/MySQL 1M peak RSS (`697.6 MiB` / `797.8 MiB`) exceeded the 512 MiB target due to driver/buffer overhead; reported honestly without modification.
