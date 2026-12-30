# BasketHunt Enterprise CMS — Phase 5.3 Self-Hosted Zero-Install Report

**Branch:** `feat/v1.1.9-phase5-3-self-hosted-installation` (stacked on `feat/v1.1.9-phase5-2-production-distribution` @ `1349d69`)  
**CMS Version:** `1.1.8` (unchanged; `main` and live `production` untouched; no release published)

## Phase 5.2 Distribution Gaps Closed
1. **Enabled `--bundle-deps` in `.github/workflows/deploy-production.yml`:**
   - Official production tree generation now runs `npm run prod:prepare -- --out /tmp/bh-prod-stage --bundle-deps`.
   - Fails publication immediately if `node_modules/` is missing, `log/stderr.log` is missing, or `log/stderr.log` is non-zero bytes.
   - Replaces `rm -rf node_modules && npm ci --omit=dev` smoke test with a **true zero-install boot test** (`node app.cjs` directly, checking `/livez`, `/install`, `/log/stderr.log` HTTP 403/404, and `bhcms status`).
   - Uses `git add -f log/stderr.log node_modules` during publication so bundled dependencies and zero-byte `stderr.log` are guaranteed to be tracked on the `production` branch.
2. **Enabled `--bundle-deps` Zero-Install Verification in `.github/workflows/validate-db.yml`:**
   - Both Node.js 24 and Node.js 26 jobs build the production tree with `--bundle-deps` and boot **`node app.cjs` directly without `npm install` or `npm ci`**.
   - Verifies extracted official fresh-install ZIP boots `startupPreflight` cleanly without `npm install`.
   - Uploads `baskethunt-cms-zero-install-validation-zip` as a downloadable CI artifact (NOT an official GitHub Release).

## Customer Zero-Install Workflow
1. Download the precompiled Fresh Installation ZIP (or `production` branch ZIP).
2. Upload and extract it into the hosting application directory.
3. Select **Node.js 24** or **26** in OLSPanel.
4. Set **Startup File** to `app.cjs`.
5. Start the application and complete `/install` in the browser.

No terminal commands, `npm install`, `npm run build`, or manual `stderr.log` creation required.

## Remaining External Verification
- Actual live Ubuntu Linux x64 / OpenLiteSpeed / OLSPanel extraction, `log/stderr.log` ownership/permission preservation, and `lsnode.js` restart behavior must be verified on the target hosting server.
