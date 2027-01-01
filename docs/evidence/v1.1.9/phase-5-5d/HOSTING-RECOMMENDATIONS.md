# Phase 5.5D — Hosting Resource Profiles & Recommendations

Script: `tools/phase5-5d/hosting-profile-benchmark.mjs`  
Raw data: [hosting-profiles-results.json](./hosting-profiles-results.json)

> [!IMPORTANT]
> Local benchmarks below enforce **Node.js V8 `--max-old-space-size` heap limits** on macOS (`darwin/arm64`). True OS-level **cgroup RAM limits** (including MariaDB/MySQL + OS + OpenLiteSpeed) are **not natively available on macOS without Docker/Linux** and are clearly distinguished.

## Measured Node.js V8 Heap-Bounded Profiles (`GET /login`, `c=16`, 5s)

| Profile | Target Tier | V8 Heap Limit | Startup (ms) | Idle RSS (MB) | Post-Load RSS (MB) | OK / Failed | RPS |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 512 MiB target | 256 MB | 249.75 | 143.66 | 289.83 | 84,910 / 0 | 16,982.0 |
| B | 1 GiB target | 384 MB | 245.30 | 142.11 | 286.03 | 78,026 / 0 | 15,605.2 |
| C | 2 GiB target | 768 MB | 247.31 | 143.81 | 292.80 | 75,159 / 0 | 15,031.8 |
| D | 4 GiB target | 1,536 MB | 246.67 | 148.19 | 308.23 | 83,984 / 0 | 16,796.8 |

## Production Hosting Recommendations

- **512 MiB total VPS**: **Not recommended** when co-hosting MariaDB/MySQL on the same host (Node alone reaches ~290 MB RSS under load).
- **1 GiB VPS**: Minimum viable for low-traffic evaluation (`--max-old-space-size=384`, `BH_DB_POOL_SIZE=4–8`).
- **2 GiB VPS**: Small production (`--max-old-space-size=768`, `BH_DB_POOL_SIZE=10–16`, 1–25 plugins).
- **4 GiB+ VPS**: Recommended enterprise (`--max-old-space-size=1536`, `BH_DB_POOL_SIZE=16–32`, up to 100 signed plugins).
