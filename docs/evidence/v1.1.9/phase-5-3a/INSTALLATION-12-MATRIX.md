# 12/12 Real Customer Installations Matrix (Phase 5.3A)

Workflow: [`.github/workflows/self-hosted-installation.yml`](https://github.com/weesaalcummar/Node-CMS/actions/runs/52860645234)  
Script: `tests/e2e/self-hosted-installation/install-matrix.mjs` (`npm run test:e2e:installation`)  
Commit: `8931085`

Every cell downloaded the **exact** prebuilt artifact from `build-artifacts` (`phase5-3a-installation-artifacts`), verified its SHA-256 checksum, extracted it into an empty isolated directory, confirmed bundled `node_modules/` and 0-byte `log/stderr.log`, booted `node app.cjs` directly (no `npm install`, `npm ci`, build, `npx`, or symlinks), completed all **31 steps** via Playwright including per-installation ownership verification, `Test Connection`, DB init, login, dashboard/Plugin Center/Update Center checks, restart, re-login, persistence check, and permanent `/install` lockout.

| # | Artifact | Node.js | Database | Steps | Status |
|---|---|---|---|---|---|
| 01 | Production Git archive | 24 | MariaDB 10.11 | 31/31 | PASS |
| 02 | Production Git archive | 26 | MariaDB 10.11 | 31/31 | PASS |
| 03 | Production Git archive | 24 | MySQL 8.0 | 31/31 | PASS |
| 04 | Production Git archive | 26 | MySQL 8.0 | 31/31 | PASS |
| 05 | Production Git archive | 24 | SQLite | 31/31 | PASS |
| 06 | Production Git archive | 26 | SQLite | 31/31 | PASS |
| 07 | Official fresh ZIP | 24 | MariaDB 10.11 | 31/31 | PASS |
| 08 | Official fresh ZIP | 26 | MariaDB 10.11 | 31/31 | PASS |
| 09 | Official fresh ZIP | 24 | MySQL 8.0 | 31/31 | PASS |
| 10 | Official fresh ZIP | 26 | MySQL 8.0 | 31/31 | PASS |
| 11 | Official fresh ZIP | 24 | SQLite | 31/31 | PASS |
| 12 | Official fresh ZIP | 26 | SQLite | 31/31 | PASS |

**Total: 12 / 12 passed (`summary-gate`: success).**
