# Production Release Gates (Phase 5.3A)

## Safeguards Implemented in `.github/workflows/deploy-production.yml`

| Gate | Previous State | Phase 5.3A State |
|---|---|---|
| Automatic `main` push publication | Published automatically on push to `main` | **Disabled** — triggers only on stable semver tag `vX.Y.Z` or explicit `workflow_dispatch` |
| Semantic version & regression check | None | **`validate-release-gate`** enforces `X.Y.Z` matching `package.json`, optional `approved_commit`, and blocks version regression against `origin/production:VERSION` |
| Bundled dependencies on Node 26 | Unbundled (`rm -rf node_modules && npm ci`) | **`--bundle-deps`** enforced on all production preparation paths with non-Linux prebuild pruning |
| Release signing key (`BH_RELEASE_SIGNING_KEY`) | Silent unsigned fallback | **Mandatory** — missing key fails publication safely; verifies `signature.json` exists in update ZIP |
| Artifact reuse | Publish job rebuilt packages | **Reuses exact validated tarball & release artifacts** uploaded by `build-and-validate-artifacts` |
| GitHub Release prerelease flag | `prerelease: true` | `prerelease: false` (stable release only) |
| Environment approval gate | None | `environment: production` required before pushing `production` branch or GitHub Release |
| `production` branch tracking | `git add -f log/stderr.log node_modules` | Preserved and verified |
