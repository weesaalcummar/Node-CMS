# Phase 6.3 — Independent CMS Performance Audit, Packaging Hardening & Release Readiness

- **Branch / Draft PR:** `feat/v1.1.9-phase5-6-final-integration` · Draft PR #20
- **CMS Version:** `1.1.9` (synchronized; NOT bumped to `1.1.10`)
- **Production Baseline:** `92c313af501bbb4301d50ce276f83b7d17943bff` (NOT modified by Phase 6.3)

## Independent Audit Findings & Fixes Implemented

| ID | Severity / Priority | Finding | Root Cause | Action Taken | Status |
|---|---|---|---|---|---|
| `PACK-01` | **P0 (Critical)** | Future production releases invisible to v1.1.8/v1.1.9 Update Center | `.github/workflows/deploy-production.yml:252` used `publish stable v${VERSION}` instead of `publish v${VERSION}` expected by `git-release-service.js` regex | Fixed line 252 to `chore(production): publish v${VERSION} from ${SHA} [skip ci]` | **VERIFIED** |
| `PACK-02` | **P0 (Critical)** | Bundled `node_modules/.bin/*` symlinks broke `extractTarGzSecure()` during live updates | `tools/prepare-production-tree.mjs` `pruneNonLinuxPrebuilds()` skipped symlinks (`if (entry.isSymbolicLink()) continue;`) | Now removes all symlinks + `.bin/` dirs, fails `scanTreeForViolations()` on any symlink; `deploy-production.yml` uses `-print0`/`-0` for `RELEASE-CHECKSUMS.sha256` & asserts 0 symlinks | **VERIFIED** (`SYMLINKS=0`, `STDERR_BYTES=0`, `56` entries pruned) |
| `VER-01` | **P1 (High)** | Version drift risk across `package.json`, `package-lock.json`, `constants.ts`, release metadata | No automated single-source test existed | Added `tests/v119-version-sync.test.ts` + updated hardcoded `1.1.8` test fixtures to `CMS_VERSION` | **VERIFIED** |
| `UI-01` | **P1 (High)** | Admin header moved/bounced on scroll, oversized mobile account drawer, iOS input zoom | `.bh-main-col` used `overflow-x: hidden`, drawer was `380px`/`100vh` on mobile, inputs inherited `13.5px` | Implemented `position: fixed` header + `overflow-x: clip`, `290×488px` mobile popover, `16px` editable mobile inputs (`viewport-fit=cover`, pinch-to-zoom preserved) | **VERIFIED** (Chromium & WebKit) |
| `RUNTIME-01` | **Audit** | Runtime caching, templates, logging, DB pool | Inspected `app-factory.ts`, `sqlite-adapter.ts`, `mariadb-adapter.ts`, `dashboard-routes.ts` | Confirmed Nunjucks `noCache: false` in prod, `/cms-assets/<fp>/` immutable 1-yr cache, `@fastify/compress`, `hashAsset()` & `runningBuild()` cached at boot, `BoundedTtlMap`, SQLite `cache_size=-16384`, MariaDB `connectionLimit=16` (`2..100`) | **VERIFIED** (no speculative rewrite needed) |

## Requirement Classification Matrix (Honest — Skipped Tests Are NOT Passed)

| Area | Status | Evidence / Exact Result |
|---|---|---|
| Lint & Build (`tsc --noEmit`, `npm run build`) | **VERIFIED** | Exit `0` |
| Production Dependency Audit (`npm audit --omit=dev --audit-level=low`) | **VERIFIED** | `0` vulnerabilities |
| Full `npm test` (SQLite + Updater + Plugins + Security + Version Sync) | **PARTIALLY VERIFIED** | **`92` passed, `0` failed, `10` skipped** (`5` MariaDB + `5` MySQL env vars unset in this run) |
| Live MariaDB Target (`10.11`) & MySQL (`8.0`) | **EXTERNALLY BLOCKED** | Not installed locally; GitHub Actions billing restricted |
| Strict `19×7` Frontend Regression (`133` checks) | **VERIFIED** | **`133/133` HTTP 200**, `0` overflows, `0` clipped, `0` CSP, `0` console errs, `0` failed reqs (`docs/evidence/v1.1.9/phase-6-3/frontend-19x7-results.json`) |
| Fixed Header, Mobile Popover & `16px` iOS Inputs (Chromium + WebKit, 14 widths) | **VERIFIED** | `0` failures in both Chromium & WebKit (`docs/evidence/v1.1.9/phase-6-1/verification-results.json`) |
| Firefox Cross-Browser Check | **EXTERNALLY BLOCKED** | Playwright Firefox Nightly macOS headless profile launch error |
| Physical iPhone Safari Verification | **EXTERNALLY BLOCKED** | Emulation verified in WebKit; physical device check required |
| Zero-Symlink Bundled Production Tree (`prepare-production-tree.mjs`) | **VERIFIED** | `SYMLINKS=0`, `STDERR_BYTES=0`, `VERSION=1.1.9` |
| `v1.1.9 → v1.1.10` Commit Regex & Semver Compatibility | **VERIFIED** | `REGEX_MATCH=true`, `semver.gt('1.1.10','1.1.9')=true` |
| HTTP Concurrency Diagnostics & `900s`/`1800s` + `20` Restarts | **VERIFIED (prior `5e5ddf1` run, CSS-only changes since)** | `9,376,181` OK / `0` fail, `20/20` restarts, zero `HTTP_500`/`429`/`502`/`503`; `ECONNRESET` only at macOS `somaxconn=128` |
| Isolated `100K`/`1M` Streaming Backup Memory (no `--expose-gc`, SQLite) | **VERIFIED (prior `5e5ddf1` run)** | `100K`: `105.1/130.1 MiB` · `1M`: `214.6/262.6 MiB` (`sha256=MATCH`) |
| Production Ed25519 Signing (`BH_RELEASE_SIGNING_KEY`) | **EXTERNALLY BLOCKED** | Secret not configured in GitHub or local env; dev key NOT substituted |
| Node.js 26 Linux x64 Staging / OLSPanel Runtime | **EXTERNALLY BLOCKED** | Verified locally on macOS ARM64 / Node.js `v24.24.0` only |

## Release Readiness Recommendation

**CONDITIONAL GO for `v1.1.9` / future `v1.1.10` release pipeline** — every locally fixable defect (`PACK-01`, `PACK-02`, `VER-01`, `UI-01`) is permanently resolved and verified. Before cutting a signed official release, restore GitHub Actions billing (for `Node 24/26`, `MariaDB 10.11`, `MySQL 8.0`), configure `BH_RELEASE_SIGNING_KEY` in GitHub Secrets, and perform one physical iPhone Safari smoke check.
