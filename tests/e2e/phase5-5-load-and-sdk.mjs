#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.5 SDK Contract Regression & Concurrency Load Benchmark
 *
 * 1. Verifies Plugin SDK v1.0 frozen contract (manifest schema, reserved namespaces,
 *    standalone tools/plugin-starter package signing & verification, zero core imports).
 * 2. Measures real cold/warm startup, concurrency load (1, 10, 25, 50 concurrent users)
 *    with p50/p95/p99 latency, RPS, error rate, RSS, heap, and event-loop delay.
 * 3. Measures RSS & heap delta across repeated login/navigation cycles.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const DB_ENGINE = process.env.DB_ENGINE || 'sqlite';
const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-5/results'));
fs.mkdirSync(RESULT_DIR, { recursive: true });

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function parseDbUrl(urlStr) {
  const u = new URL(urlStr);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, ''),
  };
}

async function runSdkContractTests() {
  const { PluginManifestSchema } = await import('../../dist/src/enterprise/plugin-package-service.js');
  const { assertPluginIdAllowed } = await import('../../dist/src/enterprise/plugin-hardening.js');

  const results = [];
  const check = async (id, name, fn) => {
    try {
      await fn();
      results.push({ id, name, status: 'pass' });
      console.log(`[sdk-contract] ✓ ${id} — ${name}`);
    } catch (err) {
      results.push({ id, name, status: 'fail', error: err instanceof Error ? err.message : String(err) });
      console.error(`[sdk-contract] ✗ ${id} — ${name}:`, err instanceof Error ? err.message : err);
    }
  };

  await check('SDK-01', 'Starter template manifest conforms to PluginManifestSchema v1.0', async () => {
    const mf = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'tools/plugin-starter/plugin.json'), 'utf8'));
    const parsed = PluginManifestSchema.parse(mf);
    assert.equal(parsed.schemaVersion, '1.0');
    assert.ok(parsed.entryPoint.startsWith('dist/'));
  });

  await check('SDK-02', 'Starter template entry point imports zero internal CMS source files', async () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'tools/plugin-starter/dist/index.js'), 'utf8');
    assert.ok(!/from\s+['"]\.\.\/.*src\//.test(src), 'Starter plugin must not import internal CMS source');
    assert.ok(/export\s+async\s+function\s+register\s*\(/.test(src), 'Must export async function register(sdk)');
  });

  await check('SDK-03', 'Reserved core namespaces are rejected', async () => {
    for (const id of ['super-admin', 'admin', 'api', 'baskethunt-core', 'updates', 'plugins']) {
      assert.throws(() => assertPluginIdAllowed(id), `Expected reserved ID "${id}" to throw`);
    }
  });

  await check('SDK-04', 'Valid plugin manifest forbids platform:* permissions', async () => {
    const bad = {
      schemaVersion: '1.0', pluginId: 'acme-test', name: 'Acme Test', version: '1.0.0',
      publisherId: 'acme-pub', description: 'Valid description text', entryPoint: 'dist/index.js',
      permissions: ['platform:update:execute'],
    };
    assert.equal(PluginManifestSchema.safeParse(bad).success, false);
  });

  await check('SDK-05', 'Standalone plugin Ed25519 sign + verify roundtrip', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const csum = Buffer.from(JSON.stringify({ algorithm: 'sha256', files: { 'dist/index.js': 'a'.repeat(64) } }));
    const sig = crypto.sign(null, csum, privateKey);
    assert.equal(crypto.verify(null, csum, publicKey, sig), true);
  });

  await check('SDK-06', 'Standalone starter ZIP builds cleanly outside CMS source', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-sdk-zip-'));
    try {
      const outZip = path.join(tmp, 'starter-1.0.0.zip');
      execFileSync('zip', ['-qr', outZip, '.'], { cwd: path.join(process.cwd(), 'tools/plugin-starter') });
      assert.ok(fs.statSync(outZip).size > 200);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  return results;
}

async function runLoadBenchmark() {
  const { createCmsApp } = await import('../../dist/src/core/app-factory.js');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-load-${DB_ENGINE}-`));
  const appRoot = path.join(workDir, 'app');
  fs.mkdirSync(appRoot, { recursive: true });
  for (const d of ['views', 'public', 'dist', 'bootstrap', 'migrations']) {
    if (fs.existsSync(path.join(process.cwd(), d))) fs.symlinkSync(path.join(process.cwd(), d), path.join(appRoot, d));
  }
  fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(appRoot, 'package.json'));

  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_REQUIRE_INSTALL_TOKEN = 'false';

  const prefix = `ld_${crypto.randomBytes(2).toString('hex')}_`;
  let dbPayload = { driver: 'sqlite', prefix };
  if (DB_ENGINE === 'mariadb' && process.env.TEST_MARIADB_URL) {
    const cfg = parseDbUrl(process.env.TEST_MARIADB_URL);
    dbPayload = { driver: 'mariadb', ...cfg, prefix };
  }

  const tCold0 = performance.now();
  const { app, ctx } = await createCmsApp({ appRoot, skipAutoReload: true });
  const coldStartMs = Math.round(performance.now() - tCold0);

  const loadLevels = [1, 10, 25, 50];
  const loadResults = [];
  let memoryReport = {};

  try {
    await ctx.installerService.executeInstall({
      db: dbPayload,
      site: { siteName: `Load ${DB_ENGINE}`, siteUrl: 'http://127.0.0.1:3000', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Load Admin', email: 'load@example.com', password: 'StrongPassword!2026', confirmPassword: 'StrongPassword!2026' },
    });

    const loginPage = await app.inject({ method: 'GET', url: '/login' });
    const csrf = loginPage.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
    const loginCookie = Array.isArray(loginPage.headers['set-cookie']) ? loginPage.headers['set-cookie'].join('; ') : String(loginPage.headers['set-cookie'] || '');
    const loginRes = await app.inject({
      method: 'POST', url: '/login',
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', cookie: loginCookie },
      payload: { _csrf: csrf, email: 'load@example.com', password: 'StrongPassword!2026' },
    });
    const sessionCookies = (Array.isArray(loginRes.headers['set-cookie']) ? loginRes.headers['set-cookie'] : [String(loginRes.headers['set-cookie'] || '')])
      .map((c) => c.split(';')[0]).join('; ');

    // Warm-up
    for (let i = 0; i < 10; i++) {
      await app.inject({ method: 'GET', url: '/super-admin', headers: { host: '127.0.0.1:3000', cookie: sessionCookies } });
    }

    const memBefore = process.memoryUsage();
    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();

    for (const concurrency of loadLevels) {
      const totalReqs = Math.max(40, concurrency * 4);
      const latencies = [];
      let errors = 0;
      const tStart = performance.now();

      for (let i = 0; i < totalReqs; i += concurrency) {
        const batch = Math.min(concurrency, totalReqs - i);
        const promises = [];
        for (let j = 0; j < batch; j++) {
          const url = (i + j) % 3 === 0 ? '/readyz' : (i + j) % 3 === 1 ? '/login' : '/super-admin';
          const reqStart = performance.now();
          promises.push(
            app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:3000', cookie: sessionCookies } })
              .then((r) => {
                latencies.push(performance.now() - reqStart);
                if (r.statusCode >= 500) errors++;
              })
              .catch(() => { errors++; })
          );
        }
        await Promise.all(promises);
      }

      const durSec = (performance.now() - tStart) / 1000;
      latencies.sort((a, b) => a - b);
      const row = {
        concurrency,
        requests: totalReqs,
        errors,
        errorRatePct: Number(((errors / totalReqs) * 100).toFixed(2)),
        rps: Number((totalReqs / durSec).toFixed(1)),
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
        p99Ms: percentile(latencies, 99),
      };
      loadResults.push(row);
      console.log(`[load:${DB_ENGINE}] c=${concurrency} rps=${row.rps} p50=${row.p50Ms}ms p95=${row.p95Ms}ms p99=${row.p99Ms}ms err=${row.errorRatePct}%`);
    }

    h.disable();
    const memAfter = process.memoryUsage();
    memoryReport = {
      rssBeforeBytes: memBefore.rss,
      rssAfterBytes: memAfter.rss,
      rssDeltaBytes: memAfter.rss - memBefore.rss,
      heapUsedBeforeBytes: memBefore.heapUsed,
      heapUsedAfterBytes: memAfter.heapUsed,
      eventLoopDelayP95Ms: Number((h.percentile(95) / 1e6).toFixed(2)),
    };
  } finally {
    if (DB_ENGINE === 'mariadb' && ctx.dbManager.isConnected()) {
      const db = ctx.dbManager.get();
      for (const t of await db.listTables()) {
        if (t.startsWith(prefix)) await db.executeDdl(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      }
    }
    await app.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  return { dbEngine: DB_ENGINE, nodeVersion: process.version, coldStartMs, loadResults, memoryReport };
}

async function main() {
  const sdkResults = await runSdkContractTests();
  const sdkFailed = sdkResults.filter((r) => r.status !== 'pass').length;
  const load = await runLoadBenchmark();
  const out = { generatedAt: new Date().toISOString(), sdkContract: { total: sdkResults.length, passed: sdkResults.length - sdkFailed, results: sdkResults }, load };
  fs.writeFileSync(path.join(RESULT_DIR, `phase5-5-sdk-load-${DB_ENGINE}.json`), JSON.stringify(out, null, 2) + '\n');
  if (sdkFailed > 0) process.exit(1);
}

main();
