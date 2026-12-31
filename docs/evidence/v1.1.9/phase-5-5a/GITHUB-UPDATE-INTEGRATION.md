# Phase 5.5A — End-to-End GitHub Update Integration

**Branch:** `feat/v1.1.9-phase5-5-enterprise-optimization` (Draft PR #17)  
**Test Suite:** `tests/e2e/phase5-5a-github-and-compat.mjs`  
**Workflow:** `.github/workflows/github-update-compatibility.yml`

## Architecture Verified

Every step of the GitHub update flow is executed by the **CMS itself** (`GitReleaseService` in `src/updater/git-release-service.ts`). Only the external GitHub network boundary is redirected to a controlled local HTTP fixture via `BH_GITHUB_API_BASE`:

1. `GitReleaseService.saveAuthConfig()` persists `{ authMethod: 'pat', repository, branch, token, actor }`.
2. `GitReleaseService.checkForUpdates()` calls:
   - `GET /repos/weesaalcummar/Node-CMS/branches/production` (verifying `Authorization: Bearer <token>`)
   - `GET /repos/weesaalcummar/Node-CMS/commits?sha=<head>&per_page=50`
   - `GET /repos/weesaalcummar/Node-CMS/contents/release-metadata.json?ref=<sha>`
3. `GitReleaseService.downloadAndStageUpdate()` downloads `/repos/weesaalcummar/Node-CMS/tarball/<sha>`, verifies required runtime files (`app.cjs`, `bootstrap/supervisor.mjs`, `ecosystem.config.cjs`, `dist/src/server.js`, `dist/migrations/0001_initial_schema.js`), validates `release-metadata.json`, computes checksums, registers the release in `ReleaseManager`, and advances progress to `100` / `downloadStage: 'ready_for_activation'`.
4. `GitReleaseService.activateRelease()` performs atomic release pointer switching, preserves tenant data, configuration, and `log/stderr.log`, records `productionCommitSha` and `sourceCommitSha`, and exposes `/livez` with `bootInstanceId`.
5. `GitReleaseService.rollbackRelease()` rolls back `v1.1.10 -> v1.1.9` cleanly and keeps `configStore.getCurrentVersion()` synchronized.
6. Error and concurrency handling covers HTTP `401` (invalid credentials), HTTP `429` (rate limit), HTTP `502` interrupted tarball download with automatic retry, untrusted Ed25519 signature rejection, and live exclusive lock blocking concurrent activation.

## No Shortcut Guarantee

- No test script downloads release tarballs via direct `fetch()`.
- Every discovery, download, verification, staging, activation, and rollback call runs through the production `GitReleaseService`, `UpdateEngine`, and `ReleaseManager` instances inside an isolated `createCmsApp()` runtime.
