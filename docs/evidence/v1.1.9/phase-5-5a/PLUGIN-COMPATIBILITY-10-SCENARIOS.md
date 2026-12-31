# Plugin Compatibility Enforcement — 10 Scenarios (`COMP-01` .. `COMP-10`)

Executed across **SQLite**, **MariaDB 10.11**, and **MySQL 8.0** (**30 total executions**).

| ID | Scenario | Verified Mechanism |
|----|----------|--------------------|
| COMP-01 | Install and activate genuine signed incompatible plugin `v1.0.0` (`maxCmsVersion: 1.1.8`) | `PluginPackageService` (`trustPublisher`, `verifyAndStageZip`, `installStagedPackage`, `setPluginStatus`) |
| COMP-02 | Discover newer CMS `v1.1.9` via `GitReleaseService` | `checkForUpdates()` |
| COMP-03 | Detect incompatible plugin through `checkCmsCompatibility` & Update Center | Exact plugin ID + `1.1.8` reason |
| COMP-04 | Reject incompatible manual signed ZIP activation | Compatibility gate blocks `1.1.9`, stays `1.1.8` |
| COMP-05 | Reject incompatible REAL staged GitHub update via `POST /super-admin/updates/git/activate` | Authenticated HTTP 302 redirect citing incompatibility |
| COMP-06 | Recheck compatibility before scheduled activation | `AutoUpdateScheduler.runTick()` returns `plugin_incompatible:bh-compatibility-test` |
| COMP-07 | Detect incompatibility introduced after staging | Post-staging compatibility revalidation |
| COMP-08 | Verify CMS and plugin remain operational after rejection | `GET /livez` 200, CMS `1.1.8`, plugin `active` |
| COMP-09 | Upgrade plugin to compatible `v1.0.1` (`minCmsVersion: 1.1.8`, `maxCmsVersion: 1.9.9`) | Real signed upgrade resolves conflict |
| COMP-10 | Successfully activate previously rejected CMS `v1.1.9` | `activateRelease()` succeeds with `v1.0.1` active |
