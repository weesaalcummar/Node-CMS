#!/usr/bin/env node
/**
 * Playwright Browser Performance Benchmark for BasketHunt Enterprise CMS.
 * Measures FCP, LCP, navigation duration, transferred bytes, JS heap memory
 * growth across repeated navigations.
 *
 * Usage:
 *   node tools/benchmark-browser.mjs --url http://127.0.0.1:3000 --email ... --password ... --out report.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const baseUrl = getArg('--url', 'http://127.0.0.1:3000').replace(/\/$/, '');
const email = getArg('--email', process.env.BENCH_EMAIL || '');
const password = getArg('--password', process.env.BENCH_PASSWORD || '');
const outPath = getArg('--out', '');
const pwPath = getArg('--playwright', '/tmp/pw-runner/node_modules/playwright-core');

const require = createRequire(import.meta.url);
const { chromium } = require(pwPath);

const routes = [
  { name: 'Super Admin Dashboard', path: '/super-admin' },
  { name: 'Plugin Center', path: '/super-admin/plugins' },
  { name: 'Update Center', path: '/super-admin/updates' },
  { name: 'Module Center', path: '/super-admin/modules' },
  { name: 'Media Library', path: '/super-admin/media' },
  { name: 'Tenant Admin Users', path: '/admin/users' },
];

const browser = await chromium.launch({ headless: true });
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  if (email && password) {
    const loginGet = await ctx.request.get(`${baseUrl}/login`);
    const html = await loginGet.text();
    const csrf = html.match(/name="_csrf"\s+value="([^"]+)"/)?.[1] || '';
    const loginRes = await ctx.request.post(`${baseUrl}/login`, {
      headers: { Origin: baseUrl },
      form: { _csrf: csrf, email, password },
      maxRedirects: 0,
    });
    if (loginRes.status() >= 400) {
      throw new Error(`Login failed with status ${loginRes.status()}`);
    }
  }

  const results = [];
  for (const r of routes) {
    const t0 = performance.now();
    await page.goto(`${baseUrl}${r.path}`, { waitUntil: 'networkidle' });
    const navMs = Math.round((performance.now() - t0) * 100) / 100;
    const perf = await page.evaluate(() => {
      const fcpEntry = performance.getEntriesByName('first-contentful-paint')[0];
      const resources = performance.getEntriesByType('resource');
      const transferredBytes = resources.reduce((sum, e) => sum + (e.transferSize || 0), 0);
      const navEntry = performance.getEntriesByType('navigation')[0];
      const heapMB = performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 : null;
      return {
        fcpMs: fcpEntry ? Math.round(fcpEntry.startTime * 100) / 100 : null,
        domCompleteMs: navEntry ? Math.round(navEntry.domComplete * 100) / 100 : null,
        transferredBytes: transferredBytes + (navEntry?.transferSize || 0),
        jsHeapMB: heapMB,
      };
    });
    results.push({ route: r.name, path: r.path, navMs, ...perf });
  }

  // Repeated navigation memory check (5 cycles)
  const memSamples = [];
  for (let i = 0; i < 5; i++) {
    await page.goto(`${baseUrl}/super-admin`, { waitUntil: 'networkidle' });
    const heapMB = await page.evaluate(() =>
      performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 100) / 100 : null
    );
    memSamples.push(heapMB);
  }

  const payload = {
    timestamp: new Date().toISOString(),
    baseUrl,
    routes: results,
    repeatedNavHeapMB: memSamples,
  };
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), JSON.stringify(payload, null, 2));
  }
  console.table(results);
  console.log('Repeated nav JS Heap (MB):', memSamples);
} finally {
  await browser.close();
}
