# Phase 5.5D — Plugin Runtime Scalability

Benchmark script: `tools/phase5-5d/plugin-runtime-scalability.mjs`  
Raw data: [plugin-runtime-scalability.json](./plugin-runtime-scalability.json)

## Environment

- Node.js `v24.24.0` (`darwin` `arm64`)
- Genuine signed Ed25519 synthetic plugin packages loaded via `loadActiveCompiledPlugins()` inside real `createCmsApp()` Fastify server bound on `127.0.0.1` (no mocks, no `app.inject()`).

## Results (0 to 100 Active Signed Plugins)

| Active Plugins | Cold Runtime Init (ms) | `/livez` Status | `/livez` (ms) | Plugin API Sample (ms) | RSS (MB) | Heap Used (MB) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 66.14 | 200 | 5.62 | — | 152.39 | 31.39 |
| 1 | 10.73 | 200 | 3.07 | 7.84 | 161.08 | 43.53 |
| 10 | 18.71 | 200 | 1.80 | 5.06 | 179.41 | 48.35 |
| 25 | 29.33 | 200 | 0.59 | 3.87 | 202.02 | 56.77 |
| 50 | 50.68 | 200 | 0.71 | 3.76 | 209.95 | 61.20 |
| 100 | 85.01 | 200 | 0.63 | 3.23 | 227.69 | 66.94 |

## Findings

- Sub-linear memory overhead: 100 active signed plugins add ~75.3 MB RSS (~0.75 MB/plugin) and ~35.5 MB heap used (~0.35 MB/plugin) over the 0-plugin baseline (within a single process loop).
- Initialization scales linearly (~0.75 ms/plugin), with 100 signed plugins initializing in **85.01 ms** and serving `/livez` in **0.63 ms** and plugin API routes in **3.23 ms**.
- No duplicate routes, no dependency ordering failures, and full Ed25519 signature + SHA-256 integrity checks preserved.
