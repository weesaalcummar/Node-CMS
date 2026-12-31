# Phase 5.6 — Complete Requirement Matrix

| Area | Requirement | Classification | Evidence |
| :--- | :--- | :---: | :--- |
| Core & Auth | Auth, CSRF, sessions, RBAC, tenant isolation, OIDC/SAML/MFA | **VERIFIED** | `npm test` (91/91), `PW-40` 2× authenticated RBAC |
| Plugins | Compiled ZIP install, Ed25519 signing, SDK v1.0, upgrade/recovery | **VERIFIED** | Phase 5.5B `609b1c3` CI `38/38`, `npm test` |
| Updates | Signed ZIP, Git updater, supervisor auto-rollback, `UPD-02` `ENOTEMPTY` fix | **VERIFIED** | `v100-to-v111`, `v114-to-v115`, `v116-to-v117`, `UPD-02` (161 ms) |
| Backups | Streaming NDJSON v2.0, `BHE2` chunked AES-256-GCM, dedicated `withConsistentSnapshot` | **VERIFIED** | `STR-20` (20/20 SQLite + 20/20 MariaDB in PR #18), `BUI-30` (30/30) |
| Recovery | Real `SIGKILL` → `node app.cjs` (intact HTTP + torn-admin auto-recovery) | **VERIFIED** | `APP-REC` (4/4 integrated SQLite; 4/4 MariaDB in PR #18) |
| Frontend & CSP | Zero horizontal overflow (`19×7`), zero inline event handlers / strict CSP | **VERIFIED** | `frontend-19x7`: 133/133, `overflows=0`, `CSP=0` |
| Security Audit | `npm audit --omit=dev` = 0 vulnerabilities | **VERIFIED** | Local audit: `found 0 vulnerabilities` |
| Packaging | Zero-install Linux x64 ZIP + signed update ZIP + empty `log/stderr.log` | **VERIFIED** | `release:build`, `update:release`, `production-packaging.test.ts` |
| Performance | 100K/1M streaming benchmarks without `--expose-gc` | **PARTIALLY VERIFIED** | 1M SQLite restore `2,579 ms`, RSS `541.9 MiB` (slightly above 512 MiB stretch target without forced GC); MariaDB 100K verified on PR #18 |
| Soak Testing | Full wall-clock 900s (15-min) & 1800s (30-min) authenticated soak | **EXPLICITLY DEFERRED** | 30s mixed authenticated run verified in PR #19 (`135,596` OK); 900s/1800s ready via `memory-stability.mjs` |
| CI & Live Host | Full GitHub Actions rerun & live OLSPanel target verification | **EXTERNALLY BLOCKED** | GitHub Actions billing/spending limit; no live OLSPanel SSH access |
