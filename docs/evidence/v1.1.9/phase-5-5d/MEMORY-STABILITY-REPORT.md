# Phase 5.5D — Application Memory & Restart Stability Report

Benchmark script: `tools/phase5-5d/memory-stability.mjs`  
Raw data: [memory-stability.json](./memory-stability.json)

## Local Executed Run (`v24.24.0`, `darwin/arm64`)

- **Workload**: Continuous external HTTP `GET /login` against compiled `node app.cjs` (`NODE_ENV=production`)
- **Duration**: 20s sustained load (CI `workflow_dispatch` supports 900s / 15-min and 1800s / 30-min runs)
- **Cold startup**: `251.97 ms`
- **Total requests**: `221,281` OK / `0` failed (~11,064 req/s)

| Elapsed (s) | Server RSS (MB) | Cumulative OK | Failed |
| ---: | ---: | ---: | ---: |
| 0.0 | 153.83 | 1 | 0 |
| 4.0 | 365.28 | 43,447 | 0 |
| 8.0 | 364.06 | 88,047 | 0 |
| 12.0 | 364.08 | 132,973 | 0 |
| 16.0 | 364.08 | 176,569 | 0 |

RSS plateaued completely flat at ~364 MB from `t=4s` through `t=16s` with zero unexplained growth.

## 20 Application-Specific Restart Cycles

- **Completed**: 20 / 20
- **Average restart-to-`/livez`**: **248.00 ms**
- **Max restart-to-`/livez`**: **249.23 ms**
- **RSS range after restart**: `144.00 MB – 149.33 MB` (stable, no leak across restarts)

## Extended 15-min / 30-min Status

Extended 15-minute (`900s`) and 30-minute (`1800s`) sustained benchmarks are wired into `.github/workflows/security-performance-validation.yml` via `workflow_dispatch` input `stability_duration_sec` and are classified as **PARTIALLY VERIFIED** until executed for the full 15/30-minute duration.
