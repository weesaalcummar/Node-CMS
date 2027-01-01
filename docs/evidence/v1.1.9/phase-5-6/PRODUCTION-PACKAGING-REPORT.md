# Phase 5.6 — Validation-Only Production Packaging Report

Artifacts built locally for validation only (**NOT published**, NOT committed to Git):
- **Production tree:** `npm run prod:prepare -- --out /tmp/bh-p56-prod-tree --bundle-deps`
  - Pruned `48–55` non-Linux prebuild entries from bundled `node_modules`.
  - `log/stderr.log` verified present and **0 bytes** before startup.
- **Fresh-install ZIP:** `artifacts/production/BasketHunt-CMS-v1.1.8-linux-x64.zip`
  - Size: `18,125,128 bytes` (`17.29 MB`), Entries: `4,983`
  - SHA-256: `d365cc3fa3bd6f4e043d5e4943b67221cd9700c1dc71f2ea743850b6641a30bd`
- **Signed update ZIP (ephemeral key `8cac24432cf7877b`):** `artifacts/updates/BasketHunt-CMS-v1.1.8-update.zip`
  - Size: `18,508,808 bytes` (`17.65 MB`), Entries: `4,783`
  - SHA-256: `49154f9f912b1ec81fe30a436d16b3704e3b5cf2c3c275fe90093e22163fad6e`
- **Upgrade tests verified:** `production-packaging.test.ts`, `v100-to-v111-manual-update.test.ts`, `v114-to-v115-upgrade.test.ts`, `v116-to-v117-upgrade.test.ts` — **8/8 PASS**.
