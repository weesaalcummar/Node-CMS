# Phase 5.5D — Hosting Resource Recommendations

> [!IMPORTANT]
> Recommendations below distinguish **Node.js process RSS**, **database memory**, and **total server RAM**. They are derived from measured idle/warm Node.js RSS (~148–228 MB with 0–100 signed plugins) and sustained load plateau (~364 MB under extreme `/login` hammering). They do **not** extrapolate production user capacity directly from CI runners.

## Resource Profiles

| Tier | Total Server RAM | Node.js Heap (`--max-old-space-size`) | `BH_DB_POOL_SIZE` | Recommended Plugin Count | Notes |
| --- | --- | --- | ---: | ---: | --- |
| Minimum (evaluation / low traffic) | 1 GiB (OS + MariaDB + Node) | `384` MB | `4–8` | 0–10 | 512 MiB total server RAM is **not recommended** when co-hosting MariaDB/MySQL on the same VPS; Node alone consumes ~148 MB idle and spikes to ~364 MB under heavy load. |
| Small Production | 2 GiB | `768` MB | `10–16` | 1–25 | Comfortable headroom for MariaDB InnoDB buffer pool (512 MB), OpenLiteSpeed, and CMS workers. |
| Recommended Enterprise | 4 GiB+ | `1536` MB | `16–32` | 1–100 | Dedicated headroom for 100 signed plugins (~228 MB RSS), InnoDB buffer pool (1–2 GiB), backups, and peak bursts. |

## Environment Caveat

Containerized cgroup-enforced 512 MiB / 1 GiB / 2 GiB / 4 GiB OS-level stress benchmarks were not run on this macOS host (`darwin/arm64`) and are documented as **EXTERNALLY BLOCKED** for full server-level memory-limit isolation.
