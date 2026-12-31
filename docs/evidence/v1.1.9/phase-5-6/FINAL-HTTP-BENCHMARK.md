# Phase 5.6 / 5.5D1 — Final HTTP Performance & Concurrency Diagnostics

- **Branch / PR:** `feat/v1.1.9-phase5-6-final-integration` · Draft PR #20
- **Script:** `tools/phase5-5d/http-benchmark.mjs` (upgraded with explicit error buckets, `connectMs`, socket reuse ratio, `keep-alive|fresh` and `burst|gradual` modes)
- **Server:** Compiled `node app.cjs` + `bootstrap/supervisor.mjs` (SQLite, external HTTP — no `app.inject()`)
- **Raw Evidence:**
  - `docs/evidence/v1.1.9/phase-5-6/results/http-benchmark-sqlite-keepalive-burst.json`
  - `docs/evidence/v1.1.9/phase-5-6/results/http-benchmark-sqlite-keepalive-gradual.json`
  - `docs/evidence/v1.1.9/phase-5-6/results/http-benchmark-sqlite-fresh-burst.json`

## Root-Cause Diagnosis of Prior `c=250` Failure Rate

Across **all three controlled modes, all 7 routes, and all concurrency stages (`c=1..500`)**:
- **HTTP `500` errors:** `0`
- **HTTP `502` / `503` errors:** `0`
- **HTTP `429` rate-limit errors:** `0`
- **Application timeouts (`ETIMEDOUT`):** `0`
- **Actual error bucket:** **99.9%+ `ECONNRESET`** (with rare `EPIPE` of 1–11 occurrences)

| Mode | Concurrency Range with 0% Errors | Behavior at `c=250` / `c=500` | Socket Reuse Ratio |
|---|---|---|---|
| `keep-alive` + `burst` | `/super-admin`, `/admin/users`, `/api/v1/plugins/bh-bench-plugin`, `/livez`: **0% up to `c=500`** | Only `/super-admin/tenants` dropped to `reuse=0.0902` with `28,325 ECONNRESET` at `c=500` | `0.87–0.99` when healthy; `0.09` when resetting |
| `keep-alive` + `gradual` | **All 7 routes: 0% up to `c=100`** | At `c=250`/`500`, `ECONNRESET` triggered once socket churn exceeded macOS `kern.ipc.somaxconn=128` | `0.97–1.00` up to `c=100`; `0.09–0.28` when resetting |
| `fresh` + `burst` (`Connection: close`) | **All 7 routes: 0% up to `c=100`** | **Every route including `/livez`** hit `ECONNRESET` at `c=250` (`reuse=0`) | `0.00` |

## Conclusion

The CMS application handles authenticated dashboards, tenant routes, and indexed DB-backed plugin APIs cleanly with zero server errors up to `c=100` (and up to `c=500` when keep-alive sockets stay warm: `/super-admin` `2,791 RPS`, `/admin/users` `4,534 RPS`, DB plugin API `8,197 RPS`, `/livez` `47,323 RPS`). The ~90% failure rate observed at `c=250`/`500` is a **client/OS TCP socket-establishment reset (`ECONNRESET`)** caused by concurrent new connections saturating the macOS default `kern.ipc.somaxconn=128` listen queue — NOT an application crash, database pool exhaustion, or rate-limit defect. No auth, RBAC, or rate-limit controls were weakened.
