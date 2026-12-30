# 20/20 Distribution & Log Preservation Tests (Phase 5.3A)

Script: `tests/e2e/self-hosted-installation/distribution-20.mjs` (`npm run test:e2e:dist`)  
Machine-readable CI output: `docs/evidence/v1.1.9/phase-5-3a/distribution-results.json`  
CI Run: https://github.com/weesaalcummar/Node-CMS/actions/runs/52860645234 (**20/20 PASS**)

All 20 scenarios (`DIST-01` .. `DIST-20`) passed in CI against both Artifact A (`Node-CMS-production-v1.1.8.zip`) and Artifact B (`BasketHunt-CMS-v1.1.8-linux-x64.zip`).

Notable findings caught & addressed during Phase 5.3A:
- **`DIST-17`:** Confirmed all 11 true `devDependencies` (`typescript`, `vite`, `esbuild`, `tsx`, `tailwindcss`, `react`, `react-dom`, `express`, `autoprefixer`, `lucide-react`, `@google/genai`) are excluded from bundled `node_modules/`. Note: `@types/node` is transitively required at runtime by `mysql2@3.27.0`.
- **`git-archive` extraction:** `tools/prepare-production-tree.mjs` now prunes third-party `*/test/fixtures` directories (specifically `@fastify/send/test/fixtures/snow ☃`) so GitHub branch archives extract cleanly.
