# BasketHunt Enterprise CMS v1.1.9 — Update Center & Release/Restart Audit

**Audited Revision:** `feat/ui-refinement-v1.1.8` @ `95b0b0b`  
**Total Findings:** **23** (5 P0, 8 P1, 9 P2, 1 P3)

---

## P0 — Critical (Stuck Maintenance Mode, Lost Release Pointer, Data Loss / False State)

| ID | Feature | Source File | Evidence | Current Behavior | Expected Behavior | Recommended Correction | Regression Risk | Verification Method |
|---|---|---|---|---|---|---|---|---|
| UPD-01 | Maintenance Mode Stuck After Git Activate/Rollback | `src/updater/git-release-service.ts:1062-1065,1114-1118,1150,1179-1183`, `src/updater/auto-update-scheduler.ts:91-95,105-109`, `src/updater/activation-queue.ts:110-120`, `bootstrap/supervisor.mjs:297-313` | `activateRelease()` and `rollbackRelease()` call `maintenance.enable(..., targetId)` and trigger `requestApplicationReload()` without ever calling `maintenance.disable()`. Supervisor never clears `maintenance.json`; `activationQueue` only clears when `jobId === plan.id`. | CMS remains permanently stuck in HTTP 503 maintenance mode after automated/Git restart or rollback | Maintenance mode clears automatically once new release passes startup health verification | Record unified activation job ID on all paths; clear `maintenance.json` after verified boot health check (including rollback) | Medium | End-to-end supervised activate + rollback test |
| UPD-02 | Supervisor Rollback Strips Commit SHAs | `bootstrap/supervisor.mjs:270-276`, `src/updater/updater-routes.ts:207` | On startup failure rollback, `writePointerAtomic()` writes `{ activatedAt, activeVersion, previousVersion, rolledBackAt, rollbackReason }` only | Drops `productionCommitSha` & `sourceCommitSha`, causing `hasValidActivePointer` to evaluate false | Full commit provenance preserved from previous release metadata | Read & preserve previous release `BUILD-INFO.json` / pointer metadata during rollback | Low | Supervisor forced-crash rollback test |
| UPD-03 | Destructive Manual ZIP Update Ordering | `src/updater/update-engine.ts:520-526,562-571,636-699,744-797` | Deletes existing `releases/<toVersion>` before validation/migrations; writes stub `releases/<fromVersion>/release.json` with no `dist/src/server.js`; catch block leaves partial `releaseDestDir`; `switchReleaseAtomic` drops `meta`; `rollbackToBackup` doesn't verify `dist/src/server.js` | Failed updates can leave corrupt/stub release dirs and unbootable rollback targets | Stage atomically into temp dir, validate target before switch, clean partial dirs on failure, preserve `meta` | Refactor manual ZIP activation to atomic staging + verified rollback target | Medium | Manual ZIP failure-injection tests |
| UPD-04 | Missing DB Rollback & Stale Version Sync on Git Activate | `src/updater/git-release-service.ts:1068-1113` | Runs `migEngine.runUp(...)` at line 1091, never restores DB backup if `switchReleaseAtomic` fails; never calls `configStore.update({ version })` or updates `installations.version` | DB & `config/app.json` drift out of sync with active release; subsequent backups record stale version | Sync `configStore` & `installations` on verified activation; restore/flag DB rollback on switch failure | Unify post-activation version sync & recovery path with `UpdateEngine` | Medium | Upgrade failure-injection test |
| UPD-05 | `app.cjs` Validates Root `package.json` Only | `app.cjs:265-282` | `validateProductionDependencies(rootDir)` inspects `rootDir/package.json` rather than `releases/<activeVersion>/package.json` | New release dependencies aren't preflight-checked in its own `node_modules`; missing root deps can block boot | Preflight checks active release's `package.json` & `node_modules` | Pass resolved active release directory to `validateProductionDependencies()` | Low | Release packaging & startup test |

---

## P1 — High Severity

| ID | Feature | Source File | Evidence | Impact | Recommended Correction |
|---|---|---|---|---|---|
| UPD-06 | Conflicting Dual Schedulers & Auth Bypass on `/updates/git/schedule` | `src/updater/auto-update-scheduler.ts:88-96`, `src/updater/updater-routes.ts:868,996-1025`, `src/updater/git-release-service.ts:317-337`, `views/updates/index.njk:846,868` | "Schedule Update" posts to `/updates/git/schedule` (`auto-update-policy.json`), skipping password re-auth, `super_admin` check, future-timestamp check, and blocking `approve_risky_migrations` unlike `/updates/git/activate` (`activation.json`) | Unauthorized/unattended risky update scheduling & split-brain scheduler state | Unify on single `activationQueue` with uniform `super_admin` + re-auth + future-date checks |
| UPD-07 | Broken Metadata Path in `POST /updates/git/download` | `src/updater/updater-routes.ts:757` | Passes `releasesRoot: ctx.paths.releaseDir` instead of `ctx.paths.releasesRoot` | `release-metadata.json` lookup targets wrong directory | Change to `ctx.paths.releasesRoot` |
| UPD-08 | 404 Form Actions in `security.njk` & `job-progress.njk` | `views/updates/security.njk:12,344,378`, `views/updates/partials/job-progress.njk:19,21` | Links/actions omit `/super-admin` prefix (`/updates`, `/settings/update-security/keys/...`) | Rotate/revoke key modals & back links 404 on submit | Prefix all with `/super-admin` |
| UPD-09 | Skipped Signature Check on Git Releases | `src/updater/git-release-service.ts:887-900` | Verifies Ed25519 signature only if both `RELEASE-SIGNATURE.sig` and `BUILD-INFO.json` exist | Stripping `.sig` lets unsigned releases stage with `signatureVerified: false` | Fail closed when trusted keys are configured (require valid signature) |
| UPD-10 | Stale Lock Handling & Unsafe Release | `src/updater/activation-queue.ts:58-68`, `src/database/schema-helpers.ts:95-160` | `recentlyLocked()` checks 10-min `mtimeMs` ignoring dead PIDs; `releaseExclusiveLock()` unlinks without verifying PID/jobId | Crashed update blocks activations for 10 min; concurrent release can delete another process's lock | Store `{ pid, jobId, acquiredAt }`, detect dead PIDs, verify owner on release |
| UPD-11 | Incomplete `activationQueue` `onReady` Verification | `src/updater/activation-queue.ts:109-121` | Marks `completed` if `releaseDir` matches + `db.ping().ok` | Doesn't verify `current-release.json`, `BUILD-INFO.json`, pending migrations, or delivered asset fingerprint | Verify all authoritative state fields before setting `completed` |
| UPD-12 | `bhcms.ts` CLI False-Positive Health Check | `src/cli/bhcms.ts:45-58,156-163` | Polls `GET /livez` immediately after dropping `restart.request` (supervisor polls every 1s) | Old process can answer `200 OK` before reload starts | Include boot PID/instanceId/version in `/livez` or wait for PID/boot change |
| UPD-13 | Supervisor Rollback/Reload Fragility | `bootstrap/supervisor.mjs:261-263,284-286,347-349` | Unguarded `JSON.parse(package.json)` in catch block; hanging `stopActiveServer()` leaves `restartInProgress=true` forever; unguarded `fs.unlinkSync(socket)` | Supervisor crash or permanent 503 during failed reload | Wrap in `try/catch`; add timeout around `stopActiveServer()` |

---

## P2 & P3 — Medium / Low Severity

| ID | Priority | Feature | Source File | Issue Summary |
|---|---|---|---|---|
| UPD-14 | P2 | Split-Brain Version Sources | `src/updater/updater-routes.ts:59,223,711,868`, `src/updater/git-release-service.ts:461-462,487,696-720`, `src/core/release-assets.ts:75-108` | Mixes compile-time `CMS_VERSION`, `configStore.version`, `BUILD-INFO.json`, and `current-release.json` |
| UPD-15 | P2 | Update History Actor Bug | `views/updates/index.njk:448`, `src/updater/update-engine.ts:81-94` | Template reads `row.triggered_by or 'System'`, DB column is `performed_by` |
| UPD-16 | P2 | Skipped Migration Step in Tracker | `src/updater/updater-routes.ts:304,310` | Step 7 shows `skipped (not required)` after migrations run because it checks `pendingCount === 0` post-apply |
| UPD-17 | P2 | 50-Commit Truncation & Cleared `pendingReleaseId` | `src/updater/git-release-service.ts:598-643,660-661` | `per_page=50` truncates sequential releases; wipes `pendingReleaseId` on `changed \|\| isUpToDate` |
| UPD-18 | P2 | `git_remote` Auth Method Dropped | `views/updates/index.njk:811-814` | `<select name="auth_method">` omits `git_remote`, silently resetting it to `pat` on save |
| UPD-19 | P2 | `GET /updates` Log Spam | `src/updater/updater-routes.ts:274-276` | Writes `warn` log to `deployments.log` on every GET while `verificationPending` |
| UPD-20 | P2 | Non-Transactional `restoreBackup()` | `src/updater/backup-service.ts:343,412-422` | Loads full dump into memory and executes without transaction; does not snapshot `shared/storage` |
| UPD-21 | P2 | Release Asset Cache Not Cleared In-Process | `src/core/release-assets.ts:28-35,75-108`, `src/core/app-factory.ts:271,524-527` | `clearReleaseAssetCaches()` never called; fingerprint captured once at boot (relies on full reload) |
| UPD-22 | P2 | Missing Rollback Job Record | `src/updater/update-engine.ts:781-793` | `rollbackToBackup()` inserts `update_history` only, no `update_jobs` entry |
| UPD-23 | P3 | Unbounded `keyRateBuckets` Map | `src/updater/update-security-routes.ts:12-30` | Expired rate-limit buckets never evicted |
