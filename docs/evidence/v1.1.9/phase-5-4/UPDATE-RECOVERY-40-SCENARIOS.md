# 40-Scenario Update & Recovery Matrix (Phase 5.4 — 120 Executions)

Script: `tests/e2e/update-recovery-40.mjs` (`npm run test:e2e:update-recovery`)  
Workflow: https://github.com/weesaalcummar/Node-CMS/actions/runs/52863409299 (**4/4 jobs green, `summary-gate` enforced 120/120**)

| Engine | Passed | Total | Backup Create (ms) | Backup Restore (ms) | Peak RSS | Archive Size | Tables |
|---|---|---|---|---|---|---|---|
| SQLite | 40 | 40 | 292 ms | 556 ms | 167.0 MiB | 12,956 bytes | 52 |
| MariaDB 10.11 | 40 | 40 | 104 ms | 644 ms | 175.6 MiB | 14,326 bytes | 52 |
| MySQL 8.0 | 40 | 40 | 89 ms | 604 ms | 169.2 MiB | 14,629 bytes | 52 |

**Total: 120 / 120 PASSED.**
