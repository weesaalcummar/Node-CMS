# Phase 5.6 — Outstanding Issues & External Blockers

1. **GitHub Actions billing block (`EXTERNALLY BLOCKED`):** Repository runner execution is blocked by GitHub account billing/spending limit (`recent account payments have failed or your spending limit needs to be increased`). Final integrated CI rerun is pending billing restoration.
2. **MySQL 8.0 local validation (`EXTERNALLY BLOCKED`):** MySQL 8.0 binary and Docker are not installed on this local machine (previously verified in CI on PR #17 `609b1c3` and PR #18 `5050028`).
3. **Live OLSPanel staging verification (`EXTERNALLY BLOCKED`):** Not performed because live server access is prohibited.
4. **Full 900s/1800s authenticated soak runs (`EXPLICITLY DEFERRED`):** Verified via 30s mixed authenticated run in PR #19; full 15-min/30-min runs deferred to staging/post-billing window.
5. **1M SQLite RSS without forced GC (`PARTIALLY VERIFIED`):** Measured `541.9 MiB` vs `512 MiB` stretch target (restored in `2,579 ms` with exact SHA-256 match).
6. **`frontend-19x7` benchmark route list:** References `/super-admin/users` and `/super-admin/health` (which return `404`); core Tenant Admin routes all return `200` with `0` overflow and `0` CSP errors.
