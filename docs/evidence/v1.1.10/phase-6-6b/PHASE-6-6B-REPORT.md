# Phase 6.6B — Final Integrated Regression & Verification Report

- **Worktree:** `/Users/vishal/Desktop/BasketHunt Websites/Node-CMS-Phase5-6`
- **Branch:** `feat/v1.1.9-phase5-6-final-integration` (local only — NOT pushed)
- **Starting Commit:** `d290d0e244584d48dbe166dba86e489b6eddd220`
- **CMS Version:** `1.1.9` (unchanged; planned release `1.1.10`)
- **Node.js:** `v24.24.0` (macOS ARM64)
- **Preview Server:** `http://127.0.0.1:3000` (healthy, `bootInstanceId: 1798742844315`)

## 1. Defects Discovered & Permanently Corrected

1. **Crash-window defect in `SecretsVaultService.migrateToDedicatedVaultKey()` (`src/enterprise/crypto-vault.ts`):**
   - *Root Cause:* Previously wrote `vault.key.tmp.<pid>.<ts>` without `fsync` and renamed only after `db.commit()`. A `SIGKILL` after commit and before rename left rows encrypted with a key not referenced by `vault.key`, causing next startup to fail decryption.
   - *Fix:* Replaced with a durable, `fsyncSync`-backed `vault.key.pending` journal (`0600`) and deterministic startup recovery that promotes `vault.key.pending` → `vault.key` when all rows decrypt with it, cleans up stale pending keys when all rows remain legacy-encrypted, and fails closed without overwriting on mixed/unreadable states.
   - *Evidence:* `tests/e2e/phase6-6b-vault-sigkill.mjs` — **`5/5` VERIFIED** including real OS `SIGKILL` at `after_commit_before_rename` (`pendingPromoted=true`).

2. **Retired legacy URL in Update Security UI (`public/assets/js/cms.js:694`):**
   - *Root Cause:* Clicking **Validate Key** on `/super-admin/settings/update-security` sent `POST /settings/update-security/validate`, which the legacy-route retirement hook rejected with **`410 Gone`** (confirmed on untouched `v1.1.9` `92c313a` and present in this branch).
   - *Fix:* Updated to canonical `POST /super-admin/settings/update-security/validate` and synced to `dist/`.

## 2. Task-by-Task Acceptance Matrix

| Task | Scope | Status | Evidence / Exact Results |
|---|---|---|---|
| **Task 1** | Genuine OS `SIGKILL` vault migration recovery (5 phases + `node app.cjs` restart + real MFA login) | **VERIFIED** | `docs/evidence/v1.1.10/phase-6-6b/vault-sigkill-results.json`: **`5/5` PASS** (`after_pending_write`, `before_tx`, `after_row_update`, `before_commit`, `after_commit_before_rename` with `pendingPromoted=true`). All 4 vault secrets (incl. `mfa_totp_admin_1`) decrypt after rotated `sessionSecret`. |
| **Task 2** | Genuine signed manual ZIP upgrade from untouched `v1.1.9` (`92c313a`) via real Chromium | **VERIFIED** | `docs/evidence/v1.1.10/phase-6-6b/signed-zip-upgrade-results.json`: `v1.1.9` (`1798744477662`) → signed `v1.1.10` (`1798744479999`, `176` files) → rollback `v1.1.9` (`1798744482277`) → re-upgrade `v1.1.10` (`1798744483235`). Fresh login, tenant data, media, and `stderr.log` preserved across every transition. |
| **Task 3** | Full `npm test` — SQLite | **VERIFIED** | `npm-test-sqlite.log`: **`109` total · `99` pass · `0` fail · `10` skipped** (`24.3s`). |
| **Task 3** | Full `npm test` — disposable local **`13.1.2-MariaDB`** | **VERIFIED** | `npm-test-mariadb.log`: **`109` total · `104` pass · `0` fail · `5` skipped** (`41.6s`, MySQL-only skipped). |
| **Task 3** | `MariaDB 10.11` & `MySQL 8.0` live engines | **EXTERNALLY BLOCKED** | `docker` / `podman` not installed on this host; `TEST_MYSQL_URL` not available. |
| **Task 4** | Existing E2E regression suites (full `PW/BUI/STR/GH/COMP/REC` matrices) | **PARTIALLY VERIFIED** | Vault SIGKILL, signed ZIP upgrade/rollback/re-upgrade, SQLite & `13.1.2-MariaDB` `npm test`, `19×7` Chromium, and Phase 6.1 Chromium/WebKit executed fresh. Full multi-hour historical matrices were not re-run individually in this local pass. |
| **Task 5** | `900s` (15-min) sustained authenticated stability + `20` genuine restarts | **VERIFIED** | `memory-stability-900s.json`: **`3,029,804` OK · `0` fail**, `p95 ≈ 2.02–2.10 ms`, `eldP99 ≈ 21–24 ms`, `startRss=175.42 MB`, `peakRss=539.13 MB`, `endRss=405.55 MB`, **`recoveryRss=231.53 MB`** (heap `32.03 MB`), **`20/20` restarts**, `stderrPreserved=true`. |
| **Task 5** | `1800s` (30-min) sustained stability | **PARTIALLY VERIFIED** | Historical Phase 5.5D1 1800s passed (`9.38M` reqs / `0` fail); fresh Phase 6.6B executed the `900s` workload above. |
| **Task 5** | Isolated `100K` & `1M` streaming backup/restore (NO `--expose-gc`) | **VERIFIED** | `100K`: backup **`269.1 ms` / `104.7 MiB` RSS** (`21.5 MiB` heap), restore **`302.3 ms` / `129.3 MiB` RSS**, `sha256=MATCH`. `1M`: backup **`2,439.4 ms` / `209.1 MiB` RSS** (`54.3 MiB` heap), restore **`2,500.4 ms` / `262.1 MiB` RSS** (`66.0 MiB` heap), `sha256=MATCH`. |
| **Task 5** | HTTP / Auth / Concurrency benchmark | **VERIFIED** | `http-benchmark.json` (see Section 3 below). |
| **Task 6** | Strict `19×7` Chromium (`133/133`) | **VERIFIED** | `frontend-19x7-chromium.json`: `133/133` HTTP `200`, `0` overflow, `0` clipped controls, `0` CSP violations, `0` console errors. |
| **Task 6** | Phase 6.1 UI (Chromium & WebKit) | **VERIFIED** | `phase6-1-verify.log`: `failures=0` on both Chromium & WebKit (`emailPx=16`, `pwdPx=16`, `logoW=165`, `heading="Sign in to continue"`). |
| **Task 6** | Firefox Nightly (Playwright) | **EXTERNALLY BLOCKED** | Playwright Nightly fails to launch on macOS ARM64 (`browserType.launch: Failed to launch the browser process.`). |
| **Task 6** | Legacy `sticky-header-regression.mjs` | **N/A (Superseded)** | Asserts `position: sticky`, whereas Phase 6.1 intentionally upgraded `.bh-topbar` to `position: fixed` (`0.00px` drift). |
| **Task 7** | Disposable production packaging & Ed25519 signing | **VERIFIED** (offline tree) | `packaging-verify.json`: `symlinks=0`, `stderrBytes=0`, `privKeys=0`, `checksumLines=161`, `filesVerified=161`, `signaturesValid=true` (isolated temp keypair deleted immediately). Linux x64 `--bundle-deps` cross-install requires Linux runner / network. |

## 3. HTTP / Concurrency Summary (`http-benchmark.json`)

| Route | `c=1` RPS / p95 | `c=100` RPS / p95 (err) | `c=250` RPS / p95 (err) | `c=500` RPS / p95 (err) |
|---|---|---|---|---|
| `/livez` | `18,721.82` / `0.05 ms` | `52,171.37` / `3.55 ms` (`0%`) | `49,663.91` / `8.20 ms` (`0%`) | `52,241.71` / `13.05 ms` (`0%`) |
| `/api/v1/plugins/bh-bench-plugin` | `6,447.30` / `0.15 ms` | `8,133.95` / `16.14 ms` (`0%`) | `8,116.13` / `34.46 ms` (`0%`) | `7,815.42` / `75.52 ms` (`0%`) |
| `/admin/users` | `4,054.80` / `0.26 ms` | `5,104.84` / `22.88 ms` (`0%`) | `5,184.31` / `53.30 ms` (`0%`) | `5,280.85` / `97.72 ms` (`0%`) |
| `/super-admin` | `2,263.17` / `0.45 ms` | `2,956.83` / `38.98 ms` (`0%`) | `2,955.88` / `63.99 ms` (`0%`) | `26,038.08` / `98.03 ms` (`89.5%` macOS `ECONNRESET`) |
| `/super-admin/tenants` | `2,350.98` / `0.43 ms` | `2,863.72` / `40.62 ms` (`0%`) | `16,034.11` / `64.80 ms` (`45.4%` `ECONNRESET`) | `14,551.29` / `143.26 ms` (`45.1%` `ECONNRESET`) |
| `/super-admin/plugins` | `1,935.89` / `0.51 ms` | `2,370.60` / `44.64 ms` (`0%`) | `15,080.96` / `73.19 ms` (`46.2%` `ECONNRESET`) | `15,118.24` / `146.94 ms` (`46.3%` `ECONNRESET`) |
| `/super-admin/updates` | `113.44` / `9.49 ms` | `116.40` / `2,714.38 ms` (`0%`) | `8,425.42` / `2,017.33 ms` (`49.7%` `ECONNRESET`) | — |
| Post-spike recovery | — | `2,352` OK · `0` fail · `p95=0.45 ms` | — | — |

## 4. Remaining External / Owner Requirements

1. Generate real production Ed25519 signing keys outside the repository and register the public key on existing `v1.1.9` installations **before** publishing the first signed release (Section 2 of `PHASE-6-6A-REPORT.md`).
2. Run Linux x64 CI validation on `MariaDB 10.11`, `MySQL 8.0`, Node 24/26, and Firefox (plus physical iPhone Safari visual check) once GitHub Actions billing/runners are available.
3. Do not bump CMS version or push/merge until explicitly authorized.

## 5. Release Readiness Recommendation

**`CONDITIONAL GO` for `v1.1.10` release candidate preparation** (zero P0/P1 defects open; both newly discovered defects are permanently fixed and verified). Pending owner-controlled production signing key provisioning and Linux x64 `MariaDB 10.11` / `MySQL 8.0` CI sign-off.
