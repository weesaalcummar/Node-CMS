# Phase 4A–4D Plugin Center Requirement Matrix

| ID | Requirement | Implementation | Verification | Status |
| --- | --- | --- | --- | --- |
| P4-01 | Ed25519 publisher trust store (isolated from CMS keys) | `migrations/0011_plugin_center_foundation.ts`, `plugin-package-service.ts` | SQLite/MariaDB/MySQL CI + Playwright | VERIFIED |
| P4-02 | Signed compiled ZIP upload, preview & explicit approval | `routes-governance.ts`, `plugins.njk` | Playwright + CI tests | VERIFIED |
| P4-03 | Full installed-package Ed25519 + SHA-256 + symlink verification | `plugin-hardening.ts` (`verifyInstalledPackage`) | `tests/v119-phase4c-hardening.test.ts` (3 DBs) | VERIFIED |
| P4-04 | Reserved namespace protection | `plugin-hardening.ts` (`assertPluginIdAllowed`) | `tests/v119-phase4c-hardening.test.ts` | VERIFIED |
| P4-05 | Dependencies, topological init & cycle detection | `plugin-hardening.ts`, `plugin-runtime.ts` | `tests/v119-phase4c-hardening.test.ts` | VERIFIED |
| P4-06 | Active dependent blocking deactivate/uninstall | `plugin-hardening.ts` (`checkDependentsBlockingAction`) | `tests/v119-phase4c-hardening.test.ts` | VERIFIED |
| P4-07 | Permission escalation approval on upgrade | `computePermissionDiff()`, `routes-governance.ts`, `plugins.njk` | Unit + route enforcement | VERIFIED |
| P4-08 | Durable operation locks & stale-lock recovery | `migrations/0012_plugin_hardening.ts`, `withPluginOperationLock()` | `tests/v119-phase4c-hardening.test.ts` | VERIFIED |
| P4-09 | Init timeout & failure quarantine + `onCleanup()` | `plugin-runtime.ts` | Live startup (`3ms`) + hardening tests | VERIFIED |
| P4-10 | Granular role permissions UI & server-side enforcement | `plugin-permissions.ts`, `routes-governance.ts`, `plugins.njk`, `plugin-runtime.ts` | `tests/v119-phase4d-completion.test.ts` (3 DBs) + Playwright | VERIFIED |
| P4-11 | Tenant isolation & assignment enable/disable/remove | `plugin-hardening.ts`, `plugin-runtime.ts`, `routes-governance.ts` | Multi-DB CI + Playwright | VERIFIED |
| P4-12 | Safe Mode (`BH_SAFE_MODE=true`) & bulk recovery controls | `plugin-runtime.ts`, `routes-governance.ts`, `plugins.njk` | Hardening tests + Playwright | VERIFIED |
| P4-13 | Default data retention & explicit purge (`DELETE <pluginId>`) | `plugin-package-service.ts`, `purgePluginData()` | Retained note verified across v1.0.0→v1.0.1 + tests | VERIFIED |
| P4-14 | CMS Update Center plugin compatibility banner | `updater-routes.ts`, `views/updates/index.njk` | Playwright (`02-update-center-plugin-compat.png`) | VERIFIED |
| P4-15 | 0–100 plugin scalability benchmark | `tools/benchmark-plugins-scalability.mjs` | `scalability-benchmark.json` (43.94ms @ 100 plugins) | VERIFIED |
| P4-16 | Standalone plugin starter & GitHub Actions CI template | `tools/plugin-starter/.github/workflows/validate-plugin.yml`, `docs/PLUGIN-SDK.md` | Checked into repo | VERIFIED |
| P4-17 | OS-level sandbox for untrusted third-party plugins | N/A (in-process JS model documented) | Untrusted execution remains disabled | DEFERRED |
| P4-18 | Live OpenLiteSpeed / OLSPanel hosting restart check | `OLSPANEL-VERIFICATION-CHECKLIST.md` | Requires target hosting server | EXTERNAL |

**Count Summary:** 16 Verified · 0 Blocked · 1 Deferred (OS-level sandbox) · 1 External (OpenLiteSpeed/OLSPanel live check).  
**Locally achievable completion:** **16 / 16 (100%)** · **Overall completion (including deferred/external):** **16 / 18 (88.9%)**.
