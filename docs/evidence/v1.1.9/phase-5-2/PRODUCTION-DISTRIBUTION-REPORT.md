# BasketHunt Enterprise CMS — Phase 5.2 Production Distribution Report

**Branch:** `feat/v1.1.9-phase5-2-production-distribution` (stacked on `feat/v1.1.9-phase5-1-playwright-suite` @ `c60fd24`)  
**CMS Version:** `1.1.8` (unchanged; no live `production` branch or release modified)

## Summary of Changes
1. **`tools/prepare-production-tree.mjs`:**
   - Always creates `log/` (`0750`) and a **zero-byte `log/stderr.log`** (`0640`) inside every fresh production tree before Node.js starts (required by OpenLiteSpeed / OLSPanel).
   - Supports `--bundle-deps` to stage isolated Linux x64 production-only `node_modules/` via `npm ci --omit=dev --ignore-scripts --no-audit --no-fund --os=linux --cpu=x64` (zero devDependencies, never copies local dev `node_modules/`).
   - Updates production `.gitignore` to allow `!log/stderr.log` while keeping `private/`, `shared/`, `releases/`, `*.sqlite*`, `.env*`, and other `*.log` excluded.
   - Strict tree scanner rejects missing or non-empty `log/stderr.log`, any forbidden dev/secret/customer paths, and source maps.
   - Rewrites `DEPLOYMENT.md` with the zero-install OLSPanel workflow (Download → Upload → Extract → Select `app.cjs` → Start → Open `/install`).
2. **`README.md`:**
   - Adds **DOWNLOAD BASKETHUNT ENTERPRISE CMS** matrix distinguishing Fresh Installation ZIP, Update ZIP, `production` Branch ZIP, and `main` Source.
   - Documents the no-terminal OLSPanel workflow and warns against overwriting existing installations directly with Fresh Install ZIPs.
3. **`tests/v119-phase5-2-distribution.test.ts`:**
   - Verifies empty `log/stderr.log` exists pre-boot (`0` bytes), zero dev/customer leaks, zero `devDependencies`, log preservation across startup/shutdown, missing `log/` recreation, HTTP 403/404 denial on `/log/stderr.log`, and `.gitignore` exclusions.

## Target Production Artifacts (Dry-Run Reference)
- Fresh Linux x64 Package: `BasketHunt-CMS-v1.1.8-linux-x64.zip` (`18.20 MB`, `5,166` entries)
- Manual Update Package: `BasketHunt-CMS-v1.1.8-update.zip` (`18.00 MB`, `4,883` entries)

## Remaining External Verification
- Actual live OpenLiteSpeed / OLSPanel extraction & `app.cjs` startup on Ubuntu Linux x64 (plus verifying `log/stderr.log` ownership/permissions preserved by hosting file manager).
- Enabling `--bundle-deps` inside `deploy-production.yml` publication step once PR stack is approved to merge.
