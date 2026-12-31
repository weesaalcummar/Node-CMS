# Phase 5.5B — Measured Recovery Performance (Run `52925965837`)

## PW-40 — Plugin Upgrade Failure & Auto-Recovery

| Engine | Migration Recovery | Init Failure Recovery | Health Check Recovery |
|--------|-------------------|----------------------|----------------------|
| **MariaDB 10.11** | 14 ms | 45 ms | 41 ms |
| **MySQL 8.0** | 43 ms | 106 ms | 87 ms |
| **SQLite** | 14 ms | 44 ms | 32 ms |

## REC-15 — Interrupted Database Restoration & Recovery

| Engine | Safety Backup | Startup Detection | Full `rollback_to_safety` Recovery |
|--------|--------------|-------------------|------------------------------------|
| **MariaDB 10.11** | 58 ms | 48 ms | 360 ms |
| **MySQL 8.0** | 71 ms | 58 ms | 713 ms |
| **SQLite** | 17 ms | 29 ms | 241 ms |

All measurements captured directly in GitHub Actions Node.js 26 runners against live disposable databases.
