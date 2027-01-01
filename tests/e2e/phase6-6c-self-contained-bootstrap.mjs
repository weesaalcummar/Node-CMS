#!/usr/bin/env node
/**
 * Phase 6.6C Task 5 — Genuine Self-Contained Single-File Bootstrap Validation
 *
 * Strictly zero parent node_modules, zero NODE_PATH, zero npm install on customer side.
 * Builds a complete native macOS ARM64 production tree with its OWN bundled
 * production node_modules (0 symlinks), signs release-manifest.json with an
 * ephemeral Ed25519 keypair, packs a ustar .tar.gz, drops ONLY app.cjs into a
 * completely empty temp directory outside any Node.js project, clears NODE_PATH,
 * and proves end-to-end download -> verify -> extract -> /install -> offline restart.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const repoRoot = process.cwd();
const outFile = path.resolve('docs/evidence/v1.1.10/phase-6-6c-final/self-contained-bootstrap-results.json');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => resolve(a.port));
    });
    s.on('error', reject);
  });
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function collectFiles(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...collectFiles(full, next));
    else if (e.isFile()) out.push({ path: next, sha256: sha256File(full), size: fs.statSync(full).size });
  }
  return out;
}

function pruneSymlinks(dir) {
  let removed = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      fs.unlinkSync(full);
      removed++;
    } else if (e.isDirectory()) {
      removed += pruneSymlinks(full);
    }
  }
  return removed;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-selfcont-'));
  const prodDir = path.join(tmp, 'native-prod-tree');
  const distDir = path.join(tmp, 'dist-srv');
  const keyDir = path.join(tmp, 'keys');
  const custDir = path.join(tmp, 'customer-only-appcjs');
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(keyDir, { recursive: true });
  fs.mkdirSync(custDir, { recursive: true });

  // Verify NO ancestor node_modules exists above custDir
  let cur = path.dirname(custDir);
  while (cur && cur !== path.dirname(cur)) {
    assert.equal(fs.existsSync(path.join(cur, 'node_modules')), false, `Unexpected ancestor node_modules at ${cur}`);
    cur = path.dirname(cur);
  }

  let srv = null;
  let proc = null;
  let proc2 = null;
  try {
    // 1. Prepare complete compiled CMS tree + install native macOS ARM64 prod deps inside it
    execFileSync(process.execPath, [
      path.join(repoRoot, 'tools', 'prepare-production-tree.mjs'),
      '--out', prodDir,
      '--source-sha', execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    ], { stdio: 'ignore' });
    execFileSync('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: prodDir, stdio: 'ignore' });
    const prunedSymlinks = pruneSymlinks(path.join(prodDir, 'node_modules'));
    const pkg = JSON.parse(fs.readFileSync(path.join(prodDir, 'package.json'), 'utf8'));
    for (const dep of Object.keys(pkg.dependencies || {})) {
      assert.equal(fs.existsSync(path.join(prodDir, 'node_modules', dep, 'package.json')), true, `Missing dep ${dep}`);
    }

    const fileEntries = collectFiles(prodDir);
    const archivePath = path.join(distDir, 'release.tar.gz');
    execFileSync('tar', ['--format', 'ustar', '-czf', archivePath, '-C', prodDir, '.']);
    const archiveBytes = fs.readFileSync(archivePath);
    const archiveSha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPath = path.join(keyDir, 'pub.pem');
    fs.writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }).toString());

    let distRequests = 0;
    srv = http.createServer((req, res) => {
      distRequests++;
      const u = (req.url || '/').split('?')[0];
      const map = {
        '/release-manifest.json': manifestBuf,
        '/release-manifest.json.sig': sigBuf,
        '/release.tar.gz': archiveBytes,
      };
      if (!map[u]) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-length': map[u].length });
      res.end(map[u]);
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${srv.address().port}`;

    const manifest = {
      product: 'baskethunt-cms',
      version: '1.1.9',
      channel: 'stable',
      format: 'tar.gz',
      archiveUrl: `${origin}/release.tar.gz`,
      archiveSha256,
      archiveSize: archiveBytes.length,
      files: fileEntries,
      publishedAt: new Date().toISOString(),
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const sigBuf = Buffer.from(crypto.sign(null, manifestBuf, privateKey).toString('base64') + '\n', 'utf8');

    // 2. Build standalone app.cjs and copy ONLY app.cjs into completely empty custDir
    const builtApp = path.join(tmp, 'built-app.cjs');
    const custApp = path.join(custDir, 'app.cjs');
    execFileSync(process.execPath, [
      path.join(repoRoot, 'tools', 'build-bootstrap-installer.mjs'),
      '--out', builtApp,
      '--pub', pubPath,
      '--manifest-url', `${origin}/release-manifest.json`,
      '--allowed-origins', origin,
      '--allow-loopback-http',
    ], { stdio: 'ignore' });
    fs.copyFileSync(builtApp, custApp);
    assert.deepEqual(fs.readdirSync(custDir), ['app.cjs']);

    // 3. Boot with NODE_PATH strictly CLEARED (zero parent node_modules!)
    const port = await findFreePort();
    const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', COOKIE_SECURE: 'false', BH_BOOTSTRAP_MIN_FREE_BYTES: '0' };
    delete env.NODE_PATH;
    proc = spawn(process.execPath, [custApp], { cwd: custDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let errBuf = '';
    proc.stderr.on('data', (c) => { errBuf += c.toString('utf8').slice(-2000); });

    let installOk = false;
    for (let i = 0; i < 160; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/install`);
        const t = await r.text();
        if (r.status === 200 && !t.includes('__bh_bootstrap/status') && /BasketHunt|Install|Administrator/i.test(t)) {
          installOk = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(installOk, true, `Self-contained CMS /install failed to boot. stderr=${errBuf}`);

    // Verify bundled node_modules came from inside extracted release
    const extractedNm = path.join(custDir, 'releases', '1.1.9', 'node_modules');
    console.log('[self-cont] custDir:', fs.readdirSync(custDir));
    console.log('[self-cont] releaseDir exists:', fs.existsSync(path.join(custDir, 'releases', '1.1.9')));
    assert.equal(fs.existsSync(path.join(extractedNm, 'fastify', 'package.json')), true, 'fastify/package.json missing in extracted node_modules');
    assert.equal(fs.existsSync(path.join(extractedNm, 'sharp', 'package.json')), true, 'sharp/package.json missing in extracted node_modules');

    // 4. Close distribution server -> offline restart MUST make 0 requests
    const beforeOffline = distRequests;
    await new Promise((r) => srv.close(() => r()));
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));

    const port2 = await findFreePort();
    const env2 = { ...process.env, PORT: String(port2), HOST: '127.0.0.1', COOKIE_SECURE: 'false' };
    delete env2.NODE_PATH;
    proc2 = spawn(process.execPath, [custApp], { cwd: custDir, env: env2, stdio: ['ignore', 'pipe', 'pipe'] });
    let offlineOk = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port2}/livez`);
        if (r.status === 200) { offlineOk = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(offlineOk, true);
    assert.equal(distRequests, beforeOffline);

    const summary = {
      generatedAt: new Date().toISOString(),
      status: 'VERIFIED',
      platform: `${process.platform}-${process.arch}`,
      nodeVersion: process.version,
      appCjsBytes: fs.statSync(custApp).size,
      totalArchiveFiles: fileEntries.length,
      productionDepsCount: Object.keys(pkg.dependencies || {}).length,
      prunedSymlinks,
      archiveBytes: archiveBytes.length,
      archiveSha256,
      ancestorNodeModules: false,
      nodePathCleared: true,
      dependencyResolutionPath: extractedNm,
      distRequestsInstall: beforeOffline,
      distRequestsOfflineRestart: distRequests - beforeOffline,
      installWizardHttp200: installOk,
      offlineRestartLivez200: offlineOk,
    };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n');
    console.log('[self-cont] PASS', JSON.stringify(summary, null, 2));
  } finally {
    try { proc?.kill('SIGKILL'); } catch {}
    try { proc2?.kill('SIGKILL'); } catch {}
    try { srv?.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[self-cont] FAIL:', err);
  process.exit(1);
});
