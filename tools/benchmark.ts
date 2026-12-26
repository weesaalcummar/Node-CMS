/**
 * Real HTTP concurrency benchmark for BasketHunt Enterprise CMS.
 * Spins up an isolated in-process Fastify instance on a random local port
 * and measures RPS, average/P95/P99 latency, error rate, and memory footprint.
 */

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createCmsApp } from '../src/core/app-factory.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx] ?? 0;
}

async function benchEndpoint(
  baseUrl: string,
  targetPath: string,
  totalRequests: number,
  concurrency: number
) {
  const latencies: number[] = [];
  let errors = 0;
  let nextIdx = 0;
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const startedAt = performance.now();

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalRequests) break;
      const reqStart = performance.now();
      await new Promise<void>((resolve) => {
        const req = http.get(`${baseUrl}${targetPath}`, { agent }, (res) => {
          res.resume();
          res.on('end', () => {
            if ((res.statusCode ?? 500) >= 400) errors++;
            latencies.push(performance.now() - reqStart);
            resolve();
          });
        });
        req.on('error', () => {
          errors++;
          latencies.push(performance.now() - reqStart);
          resolve();
        });
      });
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - startedAt) / 1000;
  agent.destroy();

  latencies.sort((a, b) => a - b);
  const avg = latencies.reduce((s, v) => s + v, 0) / Math.max(1, latencies.length);
  return {
    endpoint: targetPath,
    totalRequests,
    concurrency,
    rps: Math.round(totalRequests / elapsedSec),
    avgMs: Number(avg.toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
    errorRate: `${((errors / totalRequests) * 100).toFixed(2)}%`,
  };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-bench-'));
  const { app } = await createCmsApp({
    appRoot: process.cwd(),
    sharedRoot: path.join(tmpDir, 'shared'),
    releasesRoot: path.join(tmpDir, 'releases'),
    pointerFile: path.join(tmpDir, 'current-release.json'),
    consoleLogging: false,
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await benchEndpoint(baseUrl, '/health', 500, 25);
    const install = await benchEndpoint(baseUrl, '/install', 250, 20);
    const staticCss = await benchEndpoint(baseUrl, '/assets/css/baskethunt.css', 400, 25);
    const mem = process.memoryUsage();

    const report = {
      environment: {
        nodeVersion: process.version,
        platform: `${os.platform()} ${os.arch()}`,
        cpus: os.cpus().length,
        totalMemMB: Math.round(os.totalmem() / 1024 / 1024),
      },
      memoryMB: {
        rss: Number((mem.rss / 1024 / 1024).toFixed(1)),
        heapUsed: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
      },
      results: [health, install, staticCss],
    };
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[benchmark] Error:', err);
  process.exit(1);
});
