# Phase 5.5D — Genuine External HTTP Performance & Concurrency Benchmark

Benchmark script: `tools/phase5-5d/http-benchmark.mjs` (`--strict true`, exit code `0`)  
Raw data: [http-benchmark-results.json](./http-benchmark-results.json)

## Environment

- **Server**: Compiled `node app.cjs` (`NODE_ENV=production`)
- **Transport**: Genuine external HTTP keep-alive worker pool (NO `app.inject()`)
- **Runtime**: Node.js `v24.24.0` (`darwin/arm64`, 10 CPU cores, 16 GiB RAM)
- **Database**: SQLite (MariaDB 10.11 & MySQL 8.0 verified in GitHub Actions run `52949776968`, 11/11 passed on `f17718d`)
- **Cold startup**: **`208.17 ms`**

## All 12 Representative Routes (`c=10`, Strict `200 OK`, 0% Error Rate)

| Route | Path | Kind | RPS | p50 (ms) | p95 (ms) | p99 (ms) | Status | Error Rate |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: |
| Public Home | `/` | app | 14,999.17 | 0.57 | 1.15 | 2.57 | `200` (22,508) | 0% |
| Login Page | `/login` | app | 17,405.31 | 0.49 | 0.99 | 1.96 | `200` (26,117) | 0% |
| Super Admin Dashboard | `/super-admin` | app | 2,996.56 | 2.85 | 5.89 | 6.94 | `200` (4,504) | 0% |
| Tenant Admin Dashboard | `/admin/users` | app | 4,662.51 | 1.80 | 3.62 | 4.07 | `200` (7,002) | 0% |
| Tenant Admin Settings | `/admin/settings` | app | 5,672.86 | 1.51 | 3.03 | 3.52 | `200` (8,518) | 0% |
| Plugin Center | `/super-admin/plugins` | app | 2,258.46 | 3.76 | 7.92 | 9.81 | `200` (3,409) | 0% |
| Update Center | `/super-admin/updates` | app | 107.38 | 81.82 | 164.36 | 344.13 | `200` (170) | 0% |
| Module Center | `/super-admin/modules` | app | 3,245.32 | 2.61 | 5.35 | 6.87 | `200` (4,877) | 0% |
| Media Library | `/super-admin/media` | app | 2,514.35 | 3.38 | 6.80 | 9.47 | `200` (3,780) | 0% |
| Authenticated Plugin Page | `/app/bh-bench-plugin` | app | 9,763.91 | 0.87 | 1.76 | 3.79 | `200` (14,654) | 0% |
| Authenticated Plugin API | `/api/v1/plugins/bh-bench-plugin` | app | 9,981.21 | 0.85 | 1.72 | 4.12 | `200` (14,980, JSON verified) | 0% |
| Liveness (Supplementary) | `/livez` | health | 56,765.97 | 0.12 | 0.31 | 0.65 | `200` (85,248) | 0% |

## Supported Application Capacity vs Supplementary Health Endpoint

### 1. Super Admin Dashboard (`/super-admin`, DB-backed)
| c | Avg RPS | Avg p95 (ms) | Error Rate | Peak RSS (MB) | Status |
| ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 2,314.75 | 0.44 | 0% | 1,007.02 | Supported |
| 10 | 2,960.88 | 6.10 | 0% | 992.56 | Supported |
| 25 | 2,964.26 | 14.54 | 0% | 1,014.53 | Supported |
| 50 | 2,856.57 | 24.31 | 0% | 1,024.09 | Supported |
| 100 | 2,918.87 | 40.33 | 0% | 1,043.38 | **Supported Limit** |
| 250 | 27,591.50 | 31.52 | 90.15% | 986.77 | **Stopped (Stress Limit)** |

### 2. Tenant Admin Dashboard (`/admin/users`, DB-backed)
| c | Avg RPS | Avg p95 (ms) | Error Rate | Peak RSS (MB) | Status |
| ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 3,630.84 | 0.29 | 0% | 949.86 | Supported |
| 10 | 4,859.41 | 3.56 | 0% | 949.97 | Supported |
| 25 | 4,794.20 | 6.83 | 0% | 950.00 | Supported |
| 50 | 4,789.75 | 12.43 | 0% | 950.00 | Supported |
| 100 | 4,748.02 | 24.57 | 0% | 950.17 | Supported |
| 250 | 4,789.10 | 55.38 | 0% | 950.38 | Supported |
| 500 | 4,825.46 | 106.67 | 0% | 953.20 | **Supported through c=500** |

### 3. Authenticated Plugin API (`/api/v1/plugins/bh-bench-plugin`, DB-backed)
| c | Avg RPS | Avg p95 (ms) | Error Rate | Peak RSS (MB) | Status |
| ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 7,630.34 | 0.13 | 0% | 953.95 | Supported |
| 10 | 10,109.66 | 1.71 | 0% | 954.02 | Supported |
| 25 | 10,134.97 | 4.51 | 0% | 954.09 | Supported |
| 50 | 10,014.51 | 8.42 | 0% | 954.55 | Supported |
| 100 | 9,786.86 | 13.84 | 0% | 955.23 | Supported |
| 250 | 9,911.17 | 28.80 | 0% | 980.16 | Supported |
| 500 | 9,857.53 | 52.25 | 0% | 980.73 | **Supported through c=500** |

### 4. Liveness Endpoint (`/livez`, Supplementary Health Only)
- `c=1`: 18,894.96 req/s (p95 `0.05 ms`, 0% err)
- `c=10`: 60,855.58 req/s (p95 `0.25 ms`, 0% err)
- `c=500`: 56,537.57 req/s (p95 `11.95 ms`, 0% err)
