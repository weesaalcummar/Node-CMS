# Phase 5.6 / 5.5D1 — Complete Traceable Requirement Matrix

- **Branch / PR:** `feat/v1.1.9-phase5-6-final-integration` · Draft PR #20
- **CMS Version:** `1.1.8` (unchanged)
- **Local Verification Scope:** SQLite + Disposable local `13.1.2-MariaDB` (port `13306`, cleaned up) + Node.js 24 + Chromium Playwright
- **Historical Branch Baselines:** PR #17 (`609b1c3`, 38/38 CI jobs), PR #18 (`20a1c6f`), PR #19 (`49beda2`)

| ID | Requirement | Status | Source / Tool | Verification Method | Test ID / Result | DB Coverage (This Branch) | Evidence | Remaining Limitation |
|---|---|---|---|---|---|---|---|---|
| INT-01 | Zero-conflict integration of PR #17, #18, #19 | **PASS** | Integration branch | Git merge + build | `b280f84` merged cleanly | SQLite, MariaDB `13.1.2` | `FINAL-INTEGRATION-REPORT.md` | PRs remain Draft (not merged to `main`) |
| UI-01 | Approved login page (`165px` logo, `"Sign in to continue"`, `18px`/`400`) | **PASS** | `public/assets/css/baskethunt.css`, `views/auth/login.njk` | Playwright 19×7 + visual | `contentMatched=true` | SQLite | `FINAL-FRONTEND-REGRESSION.md` | None |
| UI-02 | Approved `200px` sidebar preserved | **PASS** | `public/assets/css/baskethunt.css` | Playwright screenshots | 5/5 Tenant Admin `1024×768` | SQLite | `screenshots/ta-*-1024x768.png` | None |
| FE-01 | Strict `19×7 = 133` HTTP 200 frontend matrix | **PASS** | `tools/phase5-5d/frontend-19x7-benchmark.mjs` | Chromium Playwright | `133/133` HTTP 200, `0` mismatch | SQLite | `frontend-19x7-results.json` | None |
| FE-02 | Zero horizontal overflow & clipped controls | **PASS** | `public/assets/css/baskethunt.css` | Chromium Playwright | `overflow=0`, `clipped=0` | SQLite | `FINAL-FRONTEND-REGRESSION.md` | None |
| FE-03 | Zero CSP violations, console errors, failed resources | **PASS** | `public/assets/js/cms.js` | Chromium Playwright | `csp=0`, `errs=0`, `failed=0` | SQLite | `frontend-19x7-results.json` | None |
| SEC-01 | Production dependency vulnerability audit | **PASS** | `package-lock.json` | `npm audit --omit=dev` | `0` vulnerabilities | N/A | Command output | None |
| SEC-02 | TypeScript lint & production build | **PASS** | `tsconfig.json`, `tsconfig.build.json` | `npm run lint && npm run build` | Exit `0` | N/A | Command output | None |
| TEST-01 | Full automated `npm test` suite (SQLite + live MariaDB) | **PASS** | `tests/*.test.ts` | `tsx --test` + `TEST_MARIADB_URL` | `96/96` executed (`0` fail, `5` MySQL skipped) | SQLite, MariaDB `13.1.2` | Command output | MySQL 8.0 & MariaDB 10.11 need CI/staging |
| PLG-01 | `PW-40` 2× independent Chromium plugin upgrade/recovery + 3-context RBAC | **PASS** | `tests/e2e/phase5-5b-pw40-browser.mjs` | Real `app.cjs` + Chromium | `10/10` SQLite, `10/10` MariaDB (`20/20`) | SQLite, MariaDB `13.1.2` | `results/pw40-browser-*.json` | MySQL 8.0 historical PR #17 CI only |
| REC-01 | `APP-REC` genuine OS `SIGKILL` crash-to-`node app.cjs` recovery | **PASS** | `tests/e2e/phase5-5b-rec15-appcjs.mjs` | Real `SIGKILL` + `node app.cjs` | `4/4` SQLite, `4/4` MariaDB (`8/8`) | SQLite, MariaDB `13.1.2` | `results/rec15-appcjs-*.json` | MySQL 8.0 historical PR #17 CI only |
| BKP-01 | `BUI-30` full browser backup/restore/schedule/retention lifecycle | **PASS** | `tests/e2e/phase5-5c-browser-backup-30.mjs` | Real Chromium Playwright | `30/30` SQLite, `30/30` MariaDB (`60/60`) | SQLite, MariaDB `13.1.2` | `results/bui30-*.json` | MySQL 8.0 historical PR #18 CI only |
| STR-01 | `STR-20` streaming failure, dedicated MVCC snapshot & real closed-conn | **PASS** | `tests/e2e/phase5-5c-streaming-failures.mjs` | Real `SIGKILL` + live DB | `20/20` SQLite, `20/20` MariaDB (`40/40`) | SQLite, MariaDB `13.1.2` | `results/str20-*.json` | MySQL 8.0 historical PR #18 CI only |
| MEM-01 | Isolated `100K` backup/restore peak RSS (`< 256 MiB`, no `--expose-gc`) | **PASS** | `tools/phase5-5d/isolated-backup-bench.mjs` | Fresh Node processes | `105.1` / `130.1 MiB` RSS, `MATCH` | SQLite | `results/isolated-backup-memory-sqlite.json` | MariaDB/MySQL 100K/1M bench pending CI |
| MEM-02 | Isolated `1M` backup/restore peak RSS (`< 512 MiB`, no `--expose-gc`) | **PASS** | `tools/phase5-5d/isolated-backup-bench.mjs` | Fresh Node processes | `214.6` / `262.6 MiB` RSS, `MATCH` | SQLite | `results/isolated-backup-memory-sqlite.json` | MariaDB/MySQL 100K/1M bench pending CI |
| HTTP-01 | Upgraded HTTP error diagnostics (`keep-alive|fresh`, `burst|gradual`) | **PASS** | `tools/phase5-5d/http-benchmark.mjs` | External HTTP vs `app.cjs` | `0` HTTP `500`/`502`/`503`/`429`; `ECONNRESET` only at `somaxconn=128` | SQLite | `FINAL-HTTP-BENCHMARK.md` | Linux `somaxconn` higher-c run pending staging |
| STB-01 | `900s` (15-min) mixed authenticated stability + idle recovery | **PASS** | `tools/phase5-5d/memory-stability.mjs` | Wall-clock `node app.cjs` | `2,975,093` OK, `0` fail, recovery `306.08 MB` / `31.97 MB` heap | SQLite | `results/memory-stability-900s.json` | None |
| STB-02 | `1800s` (30-min) mixed authenticated stability + idle recovery | **PASS** | `tools/phase5-5d/memory-stability.mjs` | Wall-clock `node app.cjs` | `6,401,088` OK, `0` fail, recovery `300.72 MB` / `31.89 MB` heap | SQLite | `results/memory-stability-1800s.json` | None |
| RST-01 | `20` genuine restart cycles (`bootInstanceId`, login, plugin, `stderr.log`) | **PASS** | `tools/phase5-5d/memory-stability.mjs` | Wall-clock `node app.cjs` | `20/20`, `avg 252.26 ms`, `stderrPreserved=true` | SQLite | `results/memory-stability-1800s.json` | None |
| PKG-01 | Validation-only zero-install fresh-install & signed update ZIPs | **PASS** | `artifacts/production/`, `artifacts/updates/` | Packaging + `npm test` | `17 MB` + `18 MB` ZIPs verified | SQLite | `PRODUCTION-PACKAGING-REPORT.md` | Validation-only (ephemeral test key) |
| EXT-01 | GitHub Actions CI matrix (Node 24/26, MariaDB 10.11, MySQL 8.0) | **BLOCKED (External)** | GitHub Actions | Account billing required | Billing block prevents runner startup | Not executed on this SHA | `OUTSTANDING-ISSUES.md` | Account billing must be resolved by owner |
| EXT-02 | Live MySQL 8.0 & MariaDB 10.11 target-version validation | **BLOCKED (External)** | Local environment | Missing MySQL 8.0 / 10.11 | Local has `13.1.2-MariaDB` only | Not executed on this SHA | `OUTSTANDING-ISSUES.md` | Requires CI or staging Linux host |

## Completion Accounting (Exact Denominators)

- **Locally achievable requirements:** **`20 / 20 = 100.0%` PASS** (`INT-01` through `PKG-01`)
- **Overall requirements (including 2 externally blocked):** **`20 / 22 = 90.9%` PASS**, **`2 / 22 = 9.1%` Externally Blocked** (`EXT-01`, `EXT-02`)
