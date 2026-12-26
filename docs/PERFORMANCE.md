# Performance Report

Measured using `npm run benchmark` (`tools/benchmark.ts`) against an isolated Fastify instance with HTTP keep-alive agents.

## Test Environment

- Runtime: Node.js `v22.24.0` (`linux x64`)
- CPUs: 2 vCPU · Total Memory: 4,096 MB
- Process memory after benchmark: RSS `255.1 MB`, Heap Used `47.2 MB` (includes `tsx` dev runner overhead; compiled `node app.cjs` uses less RSS)

## Measured Results (Development Mode — 0.00% Error Rate)

| Endpoint | Requests | Concurrency | RPS | Avg Latency | P95 Latency | P99 Latency | Error Rate |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `GET /health` | 500 | 25 | 623 | 39.16 ms | 77.14 ms | 118.12 ms | 0.00% |
| `GET /assets/css/baskethunt.css` | 400 | 25 | 579 | 42.78 ms | 88.41 ms | 131.13 ms | 0.00% |
| `GET /install` | 250 | 20 | 49 | 404.66 ms | 803.73 ms | 2218.61 ms | 0.00% |

Note: `/install` executes uncached Nunjucks compilation (`noCache: true` outside production) plus live filesystem write-probe checks on every load. Production mode (`NODE_ENV=production`) enables Nunjucks template caching and 7-day static asset cache headers with Brotli/Gzip compression.
