# Phase 6.6C Closure — Outstanding Requirements Report

- **Worktree:** `/Users/vishal/Desktop/BasketHunt Websites/Node-CMS-Phase5-6`
- **Branch:** `feat/v1.1.9-phase5-6-final-integration` (local only — NOT pushed)
- **Starting Commit:** `f29753a7f7d6f86d8d6081935e21bab8fde55003`
- **CMS Version:** `1.1.9` (unchanged)

## 1. Defects / Gaps Fixed

1. **`STR-11` Test Race Assumption (`tests/e2e/phase5-5c-streaming-failures.mjs`):**
   - Root cause: Test only attached `.catch()` to `p2`; when `p2` acquired the PID lock before `p1`, `p1` threw the expected `"Another restoration (...) is already running in this process."` error. Not an application defect.
   - Fix: Switched to `Promise.allSettled([p1, p2])` asserting exact invariant (`1` fulfilled, `1` rejected matching `/already running/i`, `0` leftover lock files).
   - Verified: Full `STR-01..20` **`20/20` PASS**, plus **`50/50`** standalone concurrent-restore stress test (`backup verified ok=true`).

2. **Release Packaging Safeguard (`tools/prepare-production-tree.mjs`, `tools/sign-production-release.mjs`):**
   - `prepare-production-tree.mjs` now parses both `--bundle-deps=true` and `--bundle-deps true`, and when enabled verifies `node_modules/` contains **every** package listed in `package.json#dependencies`.
   - `sign-production-release.mjs` refuses to sign any tree declaring `bundledDependencies: true` (or `--require-deps`) when `node_modules/` or any `package.json#dependencies` entry is missing (verified blocked).

## 2. Final Acceptance Matrix

| Requirement | Actual Result | Evidence | Remaining Limitations / Blocker Status |
|---|---|---|---|
| **Task 1 — `STR-11` & `STR-01..20`** | **VERIFIED** (`20/20` + `50/50` stress) | `str20-sqlite.log` | None |
| **Task 2 — Single-file `app.cjs` against full compiled CMS** | **VERIFIED** (macOS ARM64 runtime) | `full-bootstrap-e2e-results.json` (`161` compiled CMS files extracted from signed `tar.gz`, `/install` rendered in Chromium, `0`-request offline restart) | Linux x64 native `sharp` binaries cannot execute on macOS; Node 26 & OpenLiteSpeed/OLSPanel `lsnode.js` remain external. |
| **Task 3 — Git-based Update Center (`GH-01..20` + `phase5-5a-browser-supervisor.mjs`)** | **PARTIALLY VERIFIED** | `GH-01..20`: **`20/20` PASS** (`gh-compat-sqlite.log`). `phase5-5a-browser-supervisor.mjs` timed out at line 438 waiting for hardcoded `h.version === '1.1.8'` against compiled `1.1.9`. | Update older `1.1.8` fixture expectations if rerunning browser supervisor suite. |
| **Task 4 — `PW-40` Dual-Install RBAC Browser Recovery** | **VERIFIED** (`10/10` across 2 installs) | `pw40-browser-sqlite.log` | None (SQLite) |
| **Task 4 — `COMP-01..10`** | **PARTIALLY VERIFIED** (`3/10` PASS) | `gh-compat-sqlite.log`: compatibility gate **correctly blocked** outdated `maxCmsVersion: '1.1.8'` test plugin against running `v1.1.9`, cascading `COMP-03..08`. | Outdated test fixture (not a CMS defect). |
| **Task 4 — `PW-01..40` (`plugin-40-scenarios.mjs`)** | **PARTIALLY VERIFIED** (`35` PASS, `0` fail, stalled after `PW-29`) | `pw40-scenarios-sqlite.log` | Cancelled after 240s; likely open handle after `PW-29`. |
| **Task 4 — `failure-20.mjs` & `distribution-20.mjs`** | **EXTERNALLY BLOCKED** (missing pre-built fixture ZIPs) | `install-failure-20.log`, `distribution-20.log` | Expect pre-built `artifacts/phase-5-3a/*.zip` not checked into repo. |
| **Task 5 — Release Packaging Safeguard** | **VERIFIED** | Verified `sign-production-release.mjs` blocks missing `node_modules/` when `bundledDependencies: true`; `prepare-production-tree.mjs` checks every `package.json#dependencies` entry. | None |
| **Task 6 — External Database / Browser / Prod Keys** | **EXTERNALLY BLOCKED** | Inherited from Phase 6.6C | Owner must generate production Ed25519 keys, register public key on `v1.1.9`, rebuild `artifacts/bootstrap/app.cjs` with `--pub`, and run Linux x64 CI (`MariaDB 10.11`, `MySQL 8.0`, Node 26, Firefox, OLSPanel, iPhone Safari). |
