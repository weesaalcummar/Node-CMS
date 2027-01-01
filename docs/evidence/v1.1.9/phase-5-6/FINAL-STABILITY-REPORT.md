# Phase 5.6 / 5.5D1 — Final Extended Stability & Restart Report

- **Branch / PR:** `feat/v1.1.9-phase5-6-final-integration` · Draft PR #20
- **CMS Version:** `1.1.8` (unchanged)
- **Script:** `tools/phase5-5d/memory-stability.mjs` (no `--expose-gc`, compiled `node app.cjs` + `bootstrap/supervisor.mjs`)
- **Workload:** 7 mixed routes with real CSRF-authenticated Super Admin & Tenant Admin sessions + indexed DB-backed plugin API:
  `/super-admin`, `/super-admin/tenants`, `/super-admin/plugins`, `/super-admin/media`, `/admin/users`, `/api/v1/plugins/bh-stab-plugin`, `/`
- **Evidence JSON:**
  - `docs/evidence/v1.1.9/phase-5-6/results/memory-stability-900s.json`
  - `docs/evidence/v1.1.9/phase-5-6/results/memory-stability-1800s.json`

## Sequential Wall-Clock Results

| Metric | 900s (15 min) Run | 1800s (30 min) Run |
|---|---:|---:|
| Wall-Clock Load Duration | `900 s` | `1,800 s` |
| Idle Recovery Window | `30 s` | `30 s` |
| Total Requests (`OK` / `Fail`) | **`2,975,093` / `0`** | **`6,401,088` / `0`** |
| Sustained Throughput | `~3,306 RPS` | `~3,556 RPS` |
| Cold Startup (`/livez` ready) | `335.68 ms` | `250.54 ms` |
| Start Worker RSS / Heap | `176.55 MB` / `40.96 MB` | `175.83 MB` / `40.91 MB` |
| Peak Worker RSS / Heap | `546.14 MB` / `138.22 MB` | **`535.11 MB`** / `153.11 MB` |
| End-of-Load Worker RSS / Heap | `541.14 MB` / `106.89 MB` | **`501.22 MB`** / `56.89 MB` |
| Post-Idle Recovery RSS / Heap (no forced GC) | **`306.08 MB` / `31.97 MB`** | **`300.72 MB` / `31.89 MB`** |
| Restart Cycles | `0` (load-only run) | **`20 / 20`** (`avg 252.26 ms`) |
| `bootInstanceId` Changed Every Restart | N/A | **`true` (`20/20`)** |
| Fresh Login + Dashboard + Plugin API After Restart | N/A | **`true` (`20/20`)** |
| Persistent `stderr.log` Sentinel Preserved | **`true`** | **`true`** |

## Per-Route Request Distribution

| Route | 900s Run (all HTTP 200) | 1800s Run (all HTTP 200) |
|---|---:|---:|
| `/super-admin` | `425,013` | `914,441` |
| `/super-admin/tenants` | `425,013` | `914,442` |
| `/super-admin/plugins` | `425,013` | `914,443` |
| `/super-admin/media` | `425,014` | `914,442` |
| `/admin/users` | `425,014` | `914,440` |
| `/api/v1/plugins/bh-stab-plugin` | `425,013` | `914,440` |
| `/` | `425,013` | `914,440` |

## Memory Leak Assessment

**No memory leak detected.** Across **`9,376,181` combined authenticated requests** with zero failures:
- During sustained load, V8 heap oscillated cleanly in a bounded sawtooth (`~38–153 MB`).
- Within 10 seconds of load ending (no forced GC), heap fell to **`31.89 MB`** — lower than the initial `t=0s` reading (`40.91 MB`) — and RSS dropped by `200–235 MB` to a flat plateau (`300.72 MB` after 30 min vs `306.08 MB` after 15 min).
- Doubling the duration from 15 min to 30 min produced a **lower** peak RSS (`535.11 MB` vs `546.14 MB`) and a **lower** post-idle RSS (`300.72 MB` vs `306.08 MB`).
- Compared to the historical un-recovered baseline (`417 MB → 552 MB`), the current integrated build both bounds peak RSS under sustained load and releases memory back to baseline promptly when idle.
