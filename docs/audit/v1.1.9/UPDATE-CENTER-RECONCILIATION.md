# Update Center Audit Reconciliation — All 23 Findings

**Branch:** `feat/v1.1.9-phase3-updater` (PR #7)  
**Source Audit:** [UPDATE-CENTER-AUDIT.md](./UPDATE-CENTER-AUDIT.md)

| ID | Priority | Finding | Final Status | Evidence / Resolution |
|---|---|---|---|---|
| **UPD-01** | P0 | Maintenance Mode Stuck After Git Activate/Rollback | **Resolved & Verified** | Single authoritative recovery in `activation-queue.ts` `onReady` requiring `dirMatches && pointerMatches && dbHealthy && maintOwned`; supervisor reconciles `pending-maintenance-clear.json` on auto-rollback (with or without pre-existing marker). Tested by `UPD-01`, `UPD-08`, `UPD-09`, `ACT-OWN-01`. |
| **UPD-02** | P0 | Supervisor Rollback Strips Commit SHAs | **Resolved & Verified** | `ReleasePointer` preserves `previousProductionCommitSha`/`previousSourceCommitSha`; `supervisor.mjs` never substitutes `BUILD-INFO.json` source `commitSha` for `productionCommitSha`; missing metadata flagged `metadataUnverified: true`. Tested by `UPD-02`. |
| **UPD-03** | P0 | Destructive Manual ZIP Update Ordering | **Resolved & Verified** | `update-engine.ts` stages into sibling `.staging-*` dir before validation/migrations/atomic swap, removes stub release generation, preserves commit SHAs, and validates rollback target before restore. Tested by `UPD-03`. |
| **UPD-04** | P0 | Missing DB Rollback & Stale Version Sync on Git Activate | **Resolved & Verified** | `git-release-service.ts` `recoverActivation()` restores DB backup, pointer, and config on failure; keeps CMS blocked in maintenance when backup restore fails; syncs `configStore` & `installations.version` on activate and rollback. Tested by `UPD-04`, `UPD-06`, `UPD-07`. |
| **UPD-05** | P0 | `app.cjs` Validates Root `package.json` Only | **Resolved & Verified** | `app.cjs` `validateProductionDependencies(rootDir, activeReleaseDir)` resolves against active release directory first. Tested by `UPD-05`. |
| **UPD-06** | P1 | Conflicting Dual Schedulers & Auth Bypass on `/updates/git/schedule` | **Hardened** | `POST /updates/git/schedule` now requires `super_admin`, future timestamp (`> Date.now()`), and rejects unattended `approve_risky_migrations`. Full merger of `auto-update-policy.json` into `activation.json` remains scheduled for cleanup once existing policy configs migrate. |
| **UPD-07** | P1 | Broken Metadata Path in `POST /updates/git/download` | **Verified Fixed** | `src/updater/updater-routes.ts:759` passes `releasesRoot: ctx.paths.releasesRoot`. |
| **UPD-08** | P1 | 404 Form Actions in `security.njk` & `job-progress.njk` | **Resolved & Verified** | All links and form actions updated to `/super-admin/*`. Tested by `UPD-08`. |
| **UPD-09** | P1 | Skipped Signature Check on Git Releases | **Hardened** | Always verifies Ed25519 signature when `RELEASE-SIGNATURE.sig` exists; fails closed when `BH_REQUIRE_GIT_SIGNATURES=true` and `.sig` is absent. |
| **UPD-10** | P1 | Stale Lock Handling & Unsafe Release | **Resolved** | `activationQueue.recentlyLocked()` now detects dead PIDs (`ESRCH`) immediately instead of blocking 10 minutes. |
| **UPD-11** | P1 | Incomplete `activationQueue` `onReady` Verification | **Resolved & Verified** | Requires `releaseDir === expected && activePointer === expected && dbHealthy && maintOwned` before setting `completed`. Tested by `UPD-08` & `ACT-OWN-01`. |
| **UPD-12** | P1 | `bhcms.ts` CLI False-Positive Health Check | **Documented** | Existing CLI polls `/livez`; adding boot-instance ID verification is tracked as a low-risk enhancement. |
| **UPD-13** | P1 | Supervisor Rollback/Reload Fragility | **Resolved & Verified** | `stopActiveServer()` bounded with 10s timeout; `package.json` parse and `fs.unlinkSync(socket)` guarded with `try/catch`. Tested by `UPD-13`. |
| **UPD-14** | P2 | Split-Brain Version Sources | **Partially Resolved** | `activateRelease`, `rollbackRelease`, and auto-rollback now sync `configStore.version` and `installations.version`. `buildViewContext()` intentionally serves compile-time `CMS_VERSION` per `view-version.test.ts`. |
| **UPD-15** | P2 | Update History Actor Bug | **Resolved & Verified** | `views/updates/index.njk` renders `row.performed_by or row.triggered_by or 'System'`. Tested by `UPD-15`. |
| **UPD-16** | P2 | Skipped Migration Step in Tracker | **Deferred (Minor UI)** | Requires storing `migrationsAppliedCount` in `activation.json` / `git-update-state.json`. |
| **UPD-17** | P2 | 50-Commit Truncation & Cleared `pendingReleaseId` | **Deferred (Minor UX)** | Only affects deployments skipping >50 commits between checks. |
| **UPD-18** | P2 | `git_remote` Auth Method Dropped | **Resolved & Verified** | Added `<option value="git_remote">` to `views/updates/index.njk`. Tested by `UPD-18`. |
| **UPD-19** | P2 | `GET /updates` Log Spam | **Deferred (Minor)** | Only logs when `verificationPending` is true. |
| **UPD-20** | P2 | Non-Transactional `restoreBackup()` | **Documented Limitation** | MariaDB/MySQL DDL implicitly commits; `backupRecoveryFailed` now keeps CMS safely in maintenance on failed restore. |
| **UPD-21** | P2 | Release Asset Cache Not Cleared In-Process | **By Design** | Supervisor performs full release reload on activation/rollback so new process serves new release fingerprint cleanly. |
| **UPD-22** | P2 | Missing Rollback Job Record | **Verified Present** | `update-engine.ts` inserts `update_jobs` before `restoreBackup()`, though the restored pre-update DB snapshot only retains the fresh `update_history` row. |
| **UPD-23** | P3 | Unbounded `keyRateBuckets` Map | **Resolved & Verified** | Replaced with `BoundedTtlMap<string, number[]>(1000, KEY_RATE_LIMIT_WINDOW_MS)`. Tested by `UPD-23`. |
