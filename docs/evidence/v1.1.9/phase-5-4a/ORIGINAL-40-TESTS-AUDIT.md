# Phase 5.4A — Audit of All 40 Update & Recovery Scenarios

All 7 flagged incomplete assertions in `tests/e2e/update-recovery-40.mjs` were replaced with **real operational executions** and validated across **SQLite, live MariaDB 10.11, and live MySQL 8.0** (Run `52873623931`, **120 / 120 PASS**):

| ID | Previous Issue | Phase 5.4A Genuine Implementation | Status |
|---|---|---|---|
| `UPD-05` | Dummy `dist/src/server.js` existence check | Real `UpdateEngine.startUpdateJob(..., { wait: true })` (preflight, maintenance, backup, staging, atomic pointer switch, health check, completion, history, `stderr.log` sentinel) | PASS (3/3 DBs) |
| `UPD-08` | `getPolicy()` object check | Real `BackupService.saveBackupSchedule()` + automatic `runScheduledBackupIfDue()` execution with `trigger_type='scheduled'`, `lastBackupId`, and `nextRunAt` advancement | PASS (3/3 DBs) |
| `REC-12` | Admin row count check | Real `UpdateEngine.startUpdateJob(..., { wait: true, simulateHealthFailure: true })` verifying automatic rollback to `v1.1.9`, cleared maintenance, released lock, intact data | PASS (3/3 DBs) |
| `REC-13` | Wrong password 403 only | Wrong password `403` **plus** genuine `UpdateEngine.rollbackToBackup()` restoring `v1.1.8` with rollback history verification | PASS (3/3 DBs) |
| `REC-14` | Verified existing backup | Real 2-step DDL migration (step 1 creates table `p54_mig_step1`, step 2 fails) followed by verified backup restore removing partial table | PASS (3/3 DBs) |
| `REC-15` | Verified existing backup | Genuine dead-PID lock + interrupted `status='running'` job row, followed by recovery and successful subsequent restore | PASS (3/3 DBs) |
| `REC-20` | Repeated backup restore | **3 real sequential update/rollback cycles** (`base -> 1.1.9 -> base -> 1.1.10 -> base -> 1.1.9`) measuring RSS delta and verifying released locks & `stderr.log` | PASS (3/3 DBs) |

*Note:* Controlled local GitHub HTTP release mock replacement inside `pw-corrections.mjs` / `distribution-20.mjs` remains a partial/external follow-up; live Ubuntu/OpenLiteSpeed/OLSPanel verification remains external.
