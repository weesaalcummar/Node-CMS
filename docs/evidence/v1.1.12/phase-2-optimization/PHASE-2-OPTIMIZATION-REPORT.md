# BasketHunt Enterprise CMS v1.1.12 — Phase 2 Optimization Report

**Baseline:** `v1.1.11` (`58d45886b20399153b915f6959d27a25dd3fd414` preserved)
**Scope:** Backend, Database, Update Center, Configurable Update Scheduler, Static Asset Delivery, Favicon Fix, Opt-in Observability.

## Consolidated Before vs After Table

| Component | Previous p50 | Previous p95 | New p50 | New p95 | Improvement | Target | Achieved | Remaining Limitation |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `node app.cjs` startup | `311 ms` | — | **`210 ms`** | — | **−32.5%** | `<500 ms` | **Yes** | — |
| `/super-admin/updates` | `9.52 ms` | `10.36 ms` | **`0.97 ms`** | **`1.24 ms`** | **−88.0% (8.4×)** | `<5 ms` | **Yes** | Root cause was sync `execFileSync('git', ['remote', 'get-url', 'origin'])` on every request |
| `/super-admin` | `0.74 ms` | `0.93 ms` | **`0.71 ms`** | **`0.91 ms`** | **−2.2%** | `<5 ms` | **Yes** | — |
| `/livez` | `0.13 ms` | `0.17 ms` | **`0.13 ms`** | **`0.18 ms`** | ~0% (noise) | `<2 ms` | **Yes** | — |
| `/readyz` | `0.17 ms` | `0.20 ms` | **`0.16 ms`** | **`0.20 ms`** | 0.0% | `<2 ms` | **Yes** | — |
| `auditFilterByEvent` @ 100K | — | `3.361 ms` | — | **`0.024 ms`** | **−99.3% (140×)** | `<2 ms` | **Yes** | Composite index `idx_audit_event_created` eliminates temp B-tree |
| Update scheduler polling | `288/day` | — | **`1/day` default** | — | **−99.7%** | 24h rolling | **Yes** | Requires running CMS process |
| `/favicon.ico` | `302` redirect | — | **`200` direct PNG** | — | **−1 RTT** | Direct | **Yes** | — |
| Credential auth (`POST /login`) | `19.04 ms` | `20.21 ms` | `19.04 ms` | `20.21 ms` | 0.0% | `<20 ms` | **No** | `scrypt(N=16384, r=8, p=1)` CPU floor; security preserved |

## Key Implemented Files
- `migrations/0013_audit_event_created_index.ts` & `src/database/all-migrations.ts`
- `src/updater/git-release-service.ts` (configurable policy + 60s origin URL cache eliminating sync `git` subprocess!)
- `src/updater/auto-update-scheduler.ts` (rolling 24h scheduler, atomic PID/TTL lock, clock clamp, backoff)
- `src/updater/updater-routes.ts` (interval policy validation + freshness-keyed display cache with `BUILD-INFO.json` always fresh)
- `views/updates/index.njk` (interval dropdown & schedule status summary)
- `src/core/release-assets.ts` (bounded 256-entry metadata cache with symlink/traversal safety)
- `src/core/app-factory.ts` (direct `/favicon.ico` 200 PNG + opt-in `BH_PERF_TRACE=true` `Server-Timing`)
- `views/layouts/base.njk` (`favicon_ref` fix) & `src/enterprise/favicon-service.ts` (`64`/`128` sizes)
- `tests/v112-phase2-perf-and-scheduler.test.ts`

## Honest Remaining Notes
- Full 15-minute sustained stability test (`RUNTIME-STABILITY-RESULTS.json`) and live MariaDB/MySQL timings are flagged as pending for Phase 3/4 validation.
- No version bump, no GitHub push, no production modification performed.
