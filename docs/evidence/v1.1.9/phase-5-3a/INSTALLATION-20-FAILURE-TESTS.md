# 20/20 Installation Failure & Recovery Tests (Phase 5.3A)

Script: `tests/e2e/self-hosted-installation/failure-20.mjs` (`npm run test:e2e:inst-failures`)  
Machine-readable CI output: `docs/evidence/v1.1.9/phase-5-3a/installation-results.json`  
CI Run: https://github.com/weesaalcummar/Node-CMS/actions/runs/52860645234 (**20/20 PASS**)

All 20 scenarios (`INST-01` .. `INST-20`) passed in CI against the extracted Official Fresh Installation ZIP with live MariaDB 10.11 (for `INST-03` read-only privilege rejection) and isolated SQLite databases.

Notable real defect caught & fixed during Phase 5.3A:
- **`INST-20`:** `views/layouts/installer.njk` previously referenced `https://images.baskethunt.com/web-logo.png`. Replaced with the locally bundled `baskethunt-wordmark.svg` so installation makes **0 external requests** and works fully offline.
