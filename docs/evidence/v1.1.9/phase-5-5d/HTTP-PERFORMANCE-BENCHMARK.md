# Phase 5.5D — Genuine External HTTP Performance Benchmark

Benchmark script: `tools/phase5-5d/http-benchmark.mjs`  
Raw data: [http-benchmark-results.json](./http-benchmark-results.json)

## Test Environment

- **Server**: Compiled BasketHunt Enterprise CMS (`node app.cjs`, `NODE_ENV=production`)
- **Transport**: Genuine external HTTP keep-alive worker pool (NO `app.inject()`)
- **Runtime**: Node.js `v24.24.0` (`darwin/arm64`)
- **Database**: SQLite (MariaDB 10.11 & MySQL 8.0 run via `.github/workflows/security-performance-validation.yml`)
- **Cold startup**: `309.29 ms`

## Representative Routes (Concurrency = 10, Authentic Sessions)

| Route | Path | RPS | p50 (ms) | p95 (ms) | p99 (ms) | Error Rate |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Liveness | `/livez` | 43,545.62 | 0.15 | 0.48 | 1.39 | 0% |
| Public Home | `/` | 13,336.21 | 0.57 | 1.36 | 3.14 | 0% |
| Login Page | `/login` | 17,197.84 | 0.49 | 1.00 | 2.05 | 0% |
| Super Admin Dashboard | `/super-admin` | 2,876.68 | 2.87 | 6.12 | 9.69 | 0% |
| Plugin Center | `/super-admin/plugins` | 2,951.93 | 2.81 | 6.11 | 8.02 | 0% |
| Update Center | `/super-admin/updates` | 104.68 | 84.03 | 169.85 | 356.39 | 0% |
| Module Center | `/super-admin/modules` | 3,673.60 | 2.28 | 4.63 | 6.55 | 0% |
| Media Library | `/super-admin/media` | 2,560.03 | 3.31 | 6.67 | 9.57 | 0% |
| Tenant Admin Users | `/admin/users` | 9,504.06 | 0.89 | 1.81 | 4.29 | 100% (`403`, missing active tenant session/permission seed) |

> [!NOTE]
> Redirects (`302`) and authorization denials (`403`) are **never** counted as successful `200 OK` requests. `/super-admin/updates` is the slowest authenticated route (`p50 = 84.03 ms`) due to runtime update/trust-store checks on each render.

## Concurrency Scaling (`/livez`, 3 Runs per Stage, 0% Error Rate)

| Concurrency | Avg RPS | Avg p95 (ms) | Stopped Due to Errors? |
| ---: | ---: | ---: | --- |
| 1 | 18,622.19 | 0.06 | No |
| 10 | 57,629.50 | 0.26 | No |
| 25 | 56,887.76 | 0.74 | No |
| 50 | 56,916.99 | 1.59 | No |
| 100 | 57,117.11 | 3.40 | No |
| 250 | 55,772.51 | 6.54 | No |
| 500 | 54,389.77 | 11.76 | No |
