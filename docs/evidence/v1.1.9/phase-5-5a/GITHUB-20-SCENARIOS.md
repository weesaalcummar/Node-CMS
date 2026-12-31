# GitHub Update Integration — 20 Scenarios (`GH-01` .. `GH-20`)

Executed across **SQLite**, **MariaDB 10.11**, and **MySQL 8.0** (**60 total executions**).

| ID | Scenario | Verified Mechanism |
|----|----------|--------------------|
| GH-01 | Save and reload GitHub repository configuration | `GitReleaseService.saveAuthConfig()` |
| GH-02 | Discover newer stable release through real `GitReleaseService` | `checkForUpdates()` via `BH_GITHUB_API_BASE` |
| GH-03 | Report `up_to_date` when active commit matches remote head | Pointer + remote head SHA match |
| GH-04 | Ignore malformed/prerelease version strings during history scan | SemVer commit parser |
| GH-05 | Verify outbound GitHub request carried Bearer auth | Fixture request header inspection |
| GH-06 | Download actual tarball through `GitReleaseService.downloadAndStageUpdate` | Real HTTP tarball download & extraction |
| GH-07 | Verify download progress reached `100` and stage=`ready_for_activation` | `GitReleaseService.getState()` |
| GH-08 | Verify signed core update package signature & checksum validation | `UpdateEngine.inspectAndStagePackage()` |
| GH-09 | Verify staged release exists in `ReleaseManager` registry | `getRegistryEntry()` & `releaseExists()` |
| GH-10 | Complete real GitHub update activation `v1.1.8 -> v1.1.9` | `GitReleaseService.activateRelease()` |
| GH-11 | Verify health check & `bootInstanceId` after activation | `GET /livez` |
| GH-12 | Verify customer data, tenant, config & `stderr.log` preserved | DB query + sentinel check |
| GH-13 | Verify active release metadata & `productionCommitSha` accuracy | `ReleaseManager.getPointer()` |
| GH-14 | Perform second real GitHub update `v1.1.9 -> v1.1.10` | Real tarball download + activation |
| GH-15 | Perform real rollback `v1.1.10 -> v1.1.9` | `GitReleaseService.rollbackRelease()` |
| GH-16 | Handle invalid repository authentication (HTTP 401) | Safe error state, token not leaked |
| GH-17 | Handle GitHub rate limiting (HTTP 429) | Safe rate-limit error reporting |
| GH-18 | Handle interrupted download (502) and successful retry | Built-in network retry recovery |
| GH-19 | Reject corrupted or incorrectly signed update package | Untrusted Ed25519 key rejection |
| GH-20 | Prevent duplicate concurrent update installation | Live PID lock file enforcement |
