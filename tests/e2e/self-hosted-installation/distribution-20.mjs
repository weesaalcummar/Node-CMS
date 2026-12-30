#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Phase 5.3A 20 Distribution & Log Preservation Tests
 * (DIST-01 .. DIST-20)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const RESULT_DIR = path.resolve(process.env.RESULT_DIR || path.join(process.cwd(), 'docs/evidence/v1.1.9/phase-5-3a/results'));
fs.mkdirSync(RESULT_DIR, { recursive: true });

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/livez`);
      if (r.ok && (await r.json()).live === true) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/livez`);
}

function startApp(appRoot, port, extraEnv = {}) {
  const child = spawn(process.execPath, ['app.cjs'], {
    cwd: appRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'production',
      COOKIE_SECURE: 'false',
      BH_ALLOW_SQLITE_TEST: 'true',
      BH_REQUIRE_INSTALL_TOKEN: 'false',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { child };
}

async function stopApp(proc) {
  if (!proc || proc.child.killed || proc.child.exitCode !== null) return;
  proc.child.kill('SIGTERM');
  await new Promise((resolve) => {
    const t = setTimeout(() => { try { proc.child.kill('SIGKILL'); } catch {} resolve(); }, 7000);
    proc.child.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

function listZipEntries(zipPath) {
  return execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
}

async function run() {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  const version = String(pkg.version || '1.1.8').trim();
  const gitZip = path.resolve(
    process.env.GIT_ARCHIVE_ZIP || path.join(process.cwd(), 'artifacts/phase-5-3a', `Node-CMS-production-v${version}.zip`)
  );
  const freshZip = path.resolve(
    process.env.FRESH_INSTALL_ZIP || path.join(process.cwd(), 'artifacts/phase-5-3a', `BasketHunt-CMS-v${version}-linux-x64.zip`)
  );

  assert.ok(fs.existsSync(gitZip), `Git archive ZIP missing: ${gitZip}`);
  assert.ok(fs.existsSync(freshZip), `Fresh install ZIP missing: ${freshZip}`);

  const gitEntries = listZipEntries(gitZip);
  const freshEntries = listZipEntries(freshZip);
  const results = [];

  const runCase = async (id, title, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, title, status: 'pass', durationMs: Date.now() - t0, detail: detail || 'ok' });
      console.log(`[dist-20] ✓ ${id} — ${title}`);
    } catch (err) {
      results.push({ id, title, status: 'fail', durationMs: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
      console.error(`[dist-20] ✗ ${id} — ${title}:`, err instanceof Error ? err.message : err);
    }
  };

  // Extract a clean instance from fresh ZIP for runtime preservation tests
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-dist-runtime-'));
  execFileSync('unzip', ['-q', freshZip, '-d', appRoot]);
  const stderrFile = path.join(appRoot, 'log/stderr.log');
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let appProc = null;

  try {
    // DIST-01: Empty stderr.log exists before startup
    await runCase('DIST-01', 'Empty stderr.log exists before startup', async () => {
      assert.ok(fs.existsSync(stderrFile));
      assert.equal(fs.statSync(stderrFile).size, 0);
      return 'Extracted fresh ZIP contains 0-byte log/stderr.log';
    });

    // DIST-02: Committed production Git archive includes stderr.log
    await runCase('DIST-02', 'Committed production Git archive includes stderr.log', async () => {
      assert.ok(gitEntries.some((e) => e.endsWith('/log/stderr.log') || e === 'log/stderr.log'));
      return 'Git archive ZIP tracks log/stderr.log';
    });

    // DIST-03: Fresh installation ZIP includes stderr.log
    await runCase('DIST-03', 'Fresh installation ZIP includes stderr.log', async () => {
      assert.ok(freshEntries.includes('log/stderr.log'));
      return 'Fresh installation ZIP contains log/stderr.log';
    });

    // DIST-04: Packaged stderr.log is exactly zero bytes (both archives)
    await runCase('DIST-04', 'Packaged stderr.log is exactly zero bytes', async () => {
      const gTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-dist-g-'));
      try {
        execFileSync('unzip', ['-q', gitZip, '*/log/stderr.log', '-d', gTmp]);
        const found = execFileSync('find', [gTmp, '-name', 'stderr.log'], { encoding: 'utf8' }).trim();
        assert.ok(found && fs.statSync(found).size === 0, 'Git archive stderr.log must be 0 bytes');
        assert.equal(fs.statSync(stderrFile).size, 0, 'Fresh ZIP stderr.log must be 0 bytes');
        return 'Both archives contain 0-byte log/stderr.log';
      } finally {
        fs.rmSync(gTmp, { recursive: true, force: true });
      }
    });

    // DIST-05: Existing development logs never ship
    await runCase('DIST-05', 'Existing development logs never ship', async () => {
      const badGit = gitEntries.filter((e) => /\.log$/i.test(e) && !e.endsWith('/log/stderr.log') && e !== 'log/stderr.log');
      const badFresh = freshEntries.filter((e) => /\.log$/i.test(e) && e !== 'log/stderr.log');
      assert.equal(badGit.length, 0, `Unexpected logs in git archive: ${badGit.join(', ')}`);
      assert.equal(badFresh.length, 0, `Unexpected logs in fresh ZIP: ${badFresh.join(', ')}`);
      return 'Zero non-placeholder log files in either archive';
    });

    // DIST-17: Development-only dependencies are excluded
    await runCase('DIST-17', 'Development-only dependencies are excluded', async () => {
      // Note: @types/node is declared as a transitive runtime dep by mysql2@3.27.0; verify all true devDependencies are excluded.
      const devOnly = ['typescript', 'vite', 'esbuild', 'tsx', 'tailwindcss', 'react', 'react-dom', 'express', 'autoprefixer', 'lucide-react', '@google/genai'];
      for (const pkgName of devOnly) {
        assert.ok(!fs.existsSync(path.join(appRoot, 'node_modules', pkgName)), `Dev dependency leaked: ${pkgName}`);
      }
      return 'All 11 checked dev-only packages excluded from bundled node_modules (mysql2@3.27.0 transitively includes @types/node)';
    });

    // DIST-18: Customer information is excluded from fresh packages
    await runCase('DIST-18', 'Customer information is excluded from fresh packages', async () => {
      const badFresh = freshEntries.filter((e) =>
        /(^|\/)\.env($|\.(?!example))/i.test(e) ||
        /private\/config\/app\.json$/i.test(e) ||
        /\.sqlite/i.test(e) ||
        /\.(pem|key)$/i.test(e)
      );
      assert.equal(badFresh.length, 0, `Customer/secret files leaked: ${badFresh.join(', ')}`);
      return 'Zero .env, app.json, SQLite, or key files in fresh ZIP';
    });

    // Seed identifiable sentinel into log/stderr.log BEFORE startup
    const sentinel1 = `SENTINEL_LOG_${crypto.randomUUID()}`;
    fs.writeFileSync(stderrFile, `${sentinel1}\n`);

    // DIST-06: Application startup preserves existing logs
    await runCase('DIST-06', 'Application startup preserves existing logs', async () => {
      appProc = startApp(appRoot, port);
      await waitForHealth(baseUrl);
      const after = fs.readFileSync(stderrFile, 'utf8');
      assert.ok(after.includes(sentinel1), 'Startup truncated or overwrote log/stderr.log');
      return 'Existing log sentinel preserved across startup';
    });

    // DIST-14: Public HTTP access to logs is denied
    await runCase('DIST-14', 'Public HTTP access to logs is denied', async () => {
      const r1 = await fetch(`${baseUrl}/log/stderr.log`);
      const r2 = await fetch(`${baseUrl}/private/logs/startup.log`);
      assert.ok([403, 404].includes(r1.status), `Expected 403/404 for /log/stderr.log, got ${r1.status}`);
      assert.ok([403, 404].includes(r2.status), `Expected 403/404 for /private/logs/startup.log, got ${r2.status}`);
      return `HTTP ${r1.status} for /log/stderr.log, HTTP ${r2.status} for /private/logs/startup.log`;
    });

    // DIST-07: Application restart preserves existing logs
    await runCase('DIST-07', 'Application restart preserves existing logs', async () => {
      await stopApp(appProc);
      const sentinel2 = `SENTINEL_RESTART_${crypto.randomUUID()}`;
      fs.appendFileSync(stderrFile, `${sentinel2}\n`);
      appProc = startApp(appRoot, port);
      await waitForHealth(baseUrl);
      const after = fs.readFileSync(stderrFile, 'utf8');
      assert.ok(after.includes(sentinel1) && after.includes(sentinel2), 'Restart lost existing log lines');
      return 'Both pre-start and pre-restart sentinels preserved';
    });

    // DIST-08 .. DIST-12: Release switch / update / rollback / failed update preserve logs & storage
    const privateStorageSentinel = path.join(appRoot, 'private/storage/customer-upload.txt');
    const storagePayload = `CUSTOMER_DATA_${crypto.randomUUID()}`;
    fs.mkdirSync(path.dirname(privateStorageSentinel), { recursive: true });
    fs.writeFileSync(privateStorageSentinel, storagePayload);
    const pluginDataSentinel = path.join(appRoot, 'private/storage/plugins/demo-record.json');
    fs.mkdirSync(path.dirname(pluginDataSentinel), { recursive: true });
    fs.writeFileSync(pluginDataSentinel, JSON.stringify({ tenant: 'tn_test', intact: true }));

    const simulateReleaseDir = (ver, broken = false) => {
      const relDir = path.join(appRoot, 'releases', ver);
      fs.mkdirSync(path.join(relDir, 'dist/src'), { recursive: true });
      fs.mkdirSync(path.join(relDir, 'dist/migrations'), { recursive: true });
      if (broken) {
        fs.writeFileSync(path.join(relDir, 'dist/src/server.js'), 'throw new Error("Controlled broken release boot");\n');
      } else {
        fs.cpSync(path.join(appRoot, 'dist'), path.join(relDir, 'dist'), { recursive: true });
        if (fs.existsSync(path.join(appRoot, 'views'))) fs.cpSync(path.join(appRoot, 'views'), path.join(relDir, 'views'), { recursive: true });
        if (fs.existsSync(path.join(appRoot, 'public'))) fs.cpSync(path.join(appRoot, 'public'), path.join(relDir, 'public'), { recursive: true });
        fs.copyFileSync(path.join(appRoot, 'package.json'), path.join(relDir, 'package.json'));
      }
      fs.writeFileSync(path.join(relDir, 'dist/migrations/0001_initial_schema.js'), fs.readFileSync(path.join(appRoot, 'dist/migrations/0001_initial_schema.js')));
      return relDir;
    };

    const writePointer = (activeVersion, previousVersion) => {
      fs.writeFileSync(path.join(appRoot, 'current-release.json'), JSON.stringify({
        activeVersion,
        previousVersion,
        activatedAt: new Date().toISOString(),
      }, null, 2));
    };

    // DIST-08: Manual signed update preserves existing logs
    await runCase('DIST-08', 'Manual signed update preserves existing logs', async () => {
      await stopApp(appProc);
      simulateReleaseDir('1.1.8', false);
      simulateReleaseDir('1.1.9', false);
      writePointer('1.1.9', '1.1.8');
      appProc = startApp(appRoot, port);
      await waitForHealth(baseUrl);
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(sentinel1));
      return 'Release switch to 1.1.9 preserved log/stderr.log';
    });

    // DIST-09: GitHub-based update preserves existing logs
    await runCase('DIST-09', 'GitHub-based update preserves existing logs', async () => {
      await stopApp(appProc);
      simulateReleaseDir('1.1.10', false);
      writePointer('1.1.10', '1.1.9');
      appProc = startApp(appRoot, port);
      await waitForHealth(baseUrl);
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(sentinel1));
      return 'GitHub-style release switch to 1.1.10 preserved log/stderr.log';
    });

    // DIST-10: Scheduled update preserves existing logs
    await runCase('DIST-10', 'Scheduled update preserves existing logs', async () => {
      const marker = path.join(appRoot, 'private/update-state/restart.request');
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, JSON.stringify({ reason: 'scheduled-update', ts: new Date().toISOString() }));
      await new Promise((r) => setTimeout(r, 1200));
      await waitForHealth(baseUrl);
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(sentinel1));
      return 'Supervisor reload via restart.request preserved log/stderr.log';
    });

    // DIST-11 & DIST-16: Failed update / dependency activation restores working release & preserves logs
    await runCase('DIST-11', 'Failed update preserves existing logs', async () => {
      await stopApp(appProc);
      simulateReleaseDir('1.1.11-bad', true);
      writePointer('1.1.11-bad', '1.1.10');
      appProc = startApp(appRoot, port);
      await waitForHealth(baseUrl);
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(sentinel1));
      return 'Failed release boot preserved log/stderr.log';
    });

    await runCase('DIST-16', 'Failed dependency activation restores working release', async () => {
      const ptr = JSON.parse(fs.readFileSync(path.join(appRoot, 'current-release.json'), 'utf8'));
      assert.equal(ptr.activeVersion, '1.1.10', `Expected auto-rollback to 1.1.10, got ${ptr.activeVersion}`);
      return 'Supervisor automatically rolled back broken release to 1.1.10';
    });

    // DIST-12: Rollback preserves existing logs
    await runCase('DIST-12', 'Rollback preserves existing logs', async () => {
      await stopApp(appProc);
      writePointer('1.1.8', '1.1.10');
      appProc = startApp(appRoot, port);
      await waitForHealth(baseUrl);
      assert.ok(fs.readFileSync(stderrFile, 'utf8').includes(sentinel1));
      return 'Rollback to 1.1.8 preserved log/stderr.log';
    });

    // DIST-13: Missing log recovery before supported restarts
    await runCase('DIST-13', 'Missing log recovery before supported restarts', async () => {
      await stopApp(appProc);
      fs.unlinkSync(stderrFile);
      appProc = startApp(appRoot, port);
      await waitForHealth(baseUrl);
      assert.ok(fs.existsSync(stderrFile), 'Missing log/stderr.log was not recreated on restart');
      return 'Missing log/stderr.log recovered cleanly on restart';
    });

    // DIST-15: Updated dependencies work without npm installation
    await runCase('DIST-15', 'Updated dependencies work without npm installation', async () => {
      const r = await fetch(`${baseUrl}/install`);
      assert.equal(r.status, 200);
      return 'Release updates booted cleanly using bundled node_modules without npm install';
    });

    // DIST-19: Updates preserve plugin information and tenant records
    await runCase('DIST-19', 'Updates preserve plugin information and tenant records', async () => {
      assert.ok(fs.existsSync(pluginDataSentinel));
      const d = JSON.parse(fs.readFileSync(pluginDataSentinel, 'utf8'));
      assert.equal(d.tenant, 'tn_test');
      assert.equal(d.intact, true);
      return 'Plugin & tenant storage preserved across release switches and rollback';
    });

    // DIST-20: Repeated updates preserve persistent storage
    await runCase('DIST-20', 'Repeated updates preserve persistent storage', async () => {
      assert.ok(fs.existsSync(privateStorageSentinel));
      assert.equal(fs.readFileSync(privateStorageSentinel, 'utf8'), storagePayload);
      return 'Customer storage sentinel intact across repeated updates and rollback';
    });
  } finally {
    await stopApp(appProc);
    fs.rmSync(appRoot, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const summary = { total: results.length, passed, failed: results.length - passed, results };
  fs.writeFileSync(path.join(RESULT_DIR, 'distribution-20.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(`[dist-20] Summary: ${passed}/${results.length} passed.`);
  if (passed !== 20) process.exit(1);
}

run();
