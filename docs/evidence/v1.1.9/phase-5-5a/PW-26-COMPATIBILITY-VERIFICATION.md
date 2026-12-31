# Phase 5.5A — PW-26 Genuine Incompatible Plugin Update Enforcement

**Branch:** `feat/v1.1.9-phase5-5-enterprise-optimization` (Draft PR #17)  
**Test Suite:** `tests/e2e/phase5-5a-github-and-compat.mjs` (`COMP-01` .. `COMP-10`)  
**Browser Correction:** `tests/e2e/self-hosted-installation/pw-corrections.mjs` (removed retired `/updates/git/activate` call and `nonexistent-test-incompatible` placeholder)

## Real Plugin & Real Staged Update Setup

1. An ephemeral Ed25519 publisher (`bh-compat-pub`) is registered via `ctx.pluginPackages.trustPublisher()`.
2. A genuine signed plugin package `bh-compatibility-test` `v1.0.0` (`minCmsVersion: '1.0.0'`, `maxCmsVersion: '1.1.8'`) is verified, staged, installed, and activated via `verifyAndStageZip()` -> `installStagedPackage()` -> `setPluginStatus(..., 'active')`.
3. CMS `v1.1.9` is genuinely discovered, downloaded, and staged through `GitReleaseService` into `ReleaseManager`.
4. All enforcement paths are exercised against the **real staged `v1.1.9` release ID**:
   - `checkCmsCompatibility(ctx.pluginPackages, '1.1.9')` returns `compatible: false` citing `bh-compatibility-test` and `1.1.8`.
   - Manual signed ZIP target check blocks `v1.1.9` while keeping CMS at `1.1.8`.
   - Authenticated `POST /super-admin/updates/git/activate` with `confirm_activate: 'yes'` and real Super Admin password rejects the real staged `release_id` with HTTP `302` redirect citing plugin incompatibility.
   - `AutoUpdateScheduler.runTick()` rechecks compatibility before executing a scheduled activation and logs `Blocked scheduled activation due to plugin incompatibility` with reason `plugin_incompatible:bh-compatibility-test`.
   - Post-staging revalidation confirms incompatibility is detected even after the update is already staged.
5. Both CMS `v1.1.8` and `bh-compatibility-test@1.0.0` remain healthy and active after rejection.
6. A genuine signed upgrade `bh-compatibility-test` `v1.0.1` (`minCmsVersion: '1.1.8'`, `maxCmsVersion: '1.9.9'`) is installed and activated, resolving the conflict (`compatible: true`).
7. The previously rejected real staged CMS `v1.1.9` release is then activated successfully with `bh-compatibility-test@1.0.1` active and `log/stderr.log` preserved.
