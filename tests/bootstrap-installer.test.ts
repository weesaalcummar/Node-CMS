import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import test from 'node:test';
import zlib from 'node:zlib';

const REPO_ROOT = process.cwd();
const BUILD_TOOL = path.join(REPO_ROOT, 'tools', 'build-bootstrap-installer.mjs');

function makeTarHeader(name: string, size: number, typeFlag = '0', mode = 0o644) {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)));
  hdr.write(mode.toString(8).padStart(7, '0'), 100, 7);
  hdr.write('0000000', 108, 7);
  hdr.write('0000000', 116, 7);
  hdr.write(size.toString(8).padStart(11, '0'), 124, 11);
  hdr.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0'), 136, 11);
  hdr.write('        ', 148, 8);
  hdr.write(typeFlag, 156, 1);
  hdr.write('ustar', 257, 5);
  hdr.write('00', 263, 2);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i]!;
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return hdr;
}

function buildTarGz(entries: Array<{ name: string; content?: string; typeFlag?: string }>): Buffer {
  const chunks: Buffer[] = [];
  for (const e of entries) {
    const data = e.content !== undefined ? Buffer.from(e.content, 'utf8') : Buffer.alloc(0);
    chunks.push(makeTarHeader(e.name, data.length, e.typeFlag || '0'));
    if (data.length > 0) {
      chunks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => resolve((addr as { port: number }).port));
    });
    s.on('error', reject);
  });
}

function httpGet(port: number, urlPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

async function startDistServer(files: Record<string, Buffer>) {
  const srv = http.createServer((req, res) => {
    const p = (req.url || '/').split('?')[0]!;
    if (!files[p]) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-length': files[p]!.length });
    res.end(files[p]!);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as { port: number }).port;
  return { srv, origin: `http://127.0.0.1:${port}` };
}

function makeSignedRelease(origin: string, privPem: string, archiveEntries: Array<{ name: string; content?: string; typeFlag?: string }>, opts?: { channel?: string; corruptArchive?: boolean; wrongSig?: boolean }): Record<string, Buffer> {
  const archive = buildTarGz(archiveEntries);
  const archiveSha256 = crypto.createHash('sha256').update(archive).digest('hex');
  const fileEntries = archiveEntries
    .filter((e) => (e.typeFlag || '0') === '0' && !e.name.includes('..'))
    .map((e) => {
      const buf = Buffer.from(e.content || '', 'utf8');
      return { path: e.name, sha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length };
    });
  const manifest = {
    product: 'baskethunt-cms',
    version: '1.1.9',
    channel: opts?.channel || 'stable',
    format: 'tar.gz',
    archiveUrl: `${origin}/release.tar.gz`,
    archiveSha256,
    archiveSize: archive.length,
    files: fileEntries,
    publishedAt: new Date().toISOString(),
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const privKey = crypto.createPrivateKey(privPem);
  const sig = opts?.wrongSig
    ? crypto.sign(null, manifestBuf, crypto.generateKeyPairSync('ed25519').privateKey).toString('base64')
    : crypto.sign(null, manifestBuf, privKey).toString('base64');

  const servedArchive = opts?.corruptArchive ? Buffer.concat([archive, Buffer.from('X')]) : archive;
  return {
    '/release-manifest.json': manifestBuf,
    '/release-manifest.json.sig': Buffer.from(sig + '\n', 'utf8'),
    '/release.tar.gz': servedArchive,
  };
}

test('Bootstrap Installer: fresh install, progress page, stderr preservation, offline restart without redownload', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-boot-ok-'));
  const appDir = path.join(tmp, 'empty-app');
  const keyDir = path.join(tmp, 'keys');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(keyDir, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'log'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'log', 'stderr.log'), 'EXISTING-STDERR-SENTINEL\n');

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pubPath = path.join(keyDir, 'pub.pem');
  fs.writeFileSync(pubPath, pubPem);

  const serverCode = `
    import http from 'node:http';
    export async function startServer() {
      const port = Number(process.env.PORT || 3000);
      const srv = http.createServer((req, res) => {
        if (req.url === '/install' || req.url === '/livez') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ installedStub: true, url: req.url, version: '1.1.9' }));
          return;
        }
        res.writeHead(404); res.end('not found');
      });
      await new Promise((r) => srv.listen(port, '127.0.0.1', () => r()));
    }
  `;
  const entries = [
    { name: 'package.json', content: JSON.stringify({ name: 'baskethunt-cms', version: '1.1.9', type: 'module' }) },
    { name: 'dist/src/server.js', content: serverCode },
  ];

  const dist = await startDistServer({});
  const files = makeSignedRelease(dist.origin, privPem, entries);
  let requestCount = 0;
  dist.srv.removeAllListeners('request');
  dist.srv.on('request', (req, res) => {
    requestCount++;
    const p = (req.url || '/').split('?')[0]!;
    if (!files[p]) { res.writeHead(404); res.end('missing'); return; }
    res.writeHead(200, { 'content-length': files[p]!.length });
    res.end(files[p]!);
  });

  const builtApp = path.join(appDir, 'app.cjs');
  execFileSync(process.execPath, [
    BUILD_TOOL,
    '--out', builtApp,
    '--pub', pubPath,
    '--manifest-url', `${dist.origin}/release-manifest.json`,
    '--allowed-origins', dist.origin,
    '--allow-loopback-http',
  ], { stdio: 'ignore' });

  const port = await findFreePort();
  const proc1 = spawn(process.execPath, [builtApp], {
    cwd: appDir,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', BH_BOOTSTRAP_MIN_FREE_BYTES: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    // Wait until the installed CMS stub takes over /install
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        const res = await httpGet(port, '/install');
        if (res.status === 200 && res.body.includes('installedStub')) { ready = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'Bootstrap must download, verify, activate, and launch CMS /install');
    assert.ok(requestCount >= 3, 'First startup must download manifest, signature, and archive');
    assert.ok(fs.readFileSync(path.join(appDir, 'log', 'stderr.log'), 'utf8').includes('EXISTING-STDERR-SENTINEL'));
    proc1.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));

    // Close distribution server completely -> restart MUST work 100% offline with 0 requests!
    const beforeOfflineCount = requestCount;
    await new Promise<void>((r) => dist.srv.close(() => r()));
    const port2 = await findFreePort();
    const proc2 = spawn(process.execPath, [builtApp], {
      cwd: appDir,
      env: { ...process.env, PORT: String(port2), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let offlineOk = false;
      for (let i = 0; i < 40; i++) {
        try {
          const res = await httpGet(port2, '/livez');
          if (res.status === 200 && res.body.includes('installedStub')) { offlineOk = true; break; }
        } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(offlineOk, true, 'Restart after install must succeed offline without redownloading');
      assert.equal(requestCount, beforeOfflineCount);
    } finally {
      proc2.kill('SIGKILL');
    }
  } finally {
    try { proc1.kill('SIGKILL'); } catch {}
    try { dist.srv.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Bootstrap Installer: rejects invalid signature, corrupted archive, symlink entry, path traversal, and protects damaged existing install', async () => {
  const scenarios = ['wrong_sig', 'corrupt_archive', 'symlink_entry', 'path_traversal'] as const;
  for (const sc of scenarios) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `bh-boot-${sc}-`));
    const appDir = path.join(tmp, 'app');
    const keyDir = path.join(tmp, 'keys');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(keyDir, { recursive: true });

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPath = path.join(keyDir, 'pub.pem');
    fs.writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const entries = sc === 'symlink_entry'
      ? [{ name: 'package.json', content: '{}' }, { name: 'evil-link', typeFlag: '2' }]
      : sc === 'path_traversal'
        ? [{ name: 'package.json', content: '{}' }, { name: '../escape.js', content: 'bad' }]
        : [{ name: 'package.json', content: '{}' }, { name: 'dist/src/server.js', content: 'export function startServer(){}' }];

    const dist = await startDistServer({});
    const files = makeSignedRelease(dist.origin, privPem, entries, {
      wrongSig: sc === 'wrong_sig',
      corruptArchive: sc === 'corrupt_archive',
    });
    dist.srv.removeAllListeners('request');
    dist.srv.on('request', (req, res) => {
      const p = (req.url || '/').split('?')[0]!;
      if (!files[p]) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-length': files[p]!.length });
      res.end(files[p]!);
    });

    const builtApp = path.join(appDir, 'app.cjs');
    execFileSync(process.execPath, [
      BUILD_TOOL, '--out', builtApp, '--pub', pubPath,
      '--manifest-url', `${dist.origin}/release-manifest.json`,
      '--allowed-origins', dist.origin, '--allow-loopback-http',
    ], { stdio: 'ignore' });

    const port = await findFreePort();
    const proc = spawn(process.execPath, [builtApp], {
      cwd: appDir,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', BH_BOOTSTRAP_MIN_FREE_BYTES: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      let status: { failed?: boolean; ready?: boolean } | null = null;
      for (let i = 0; i < 60; i++) {
        try {
          const r = await httpGet(port, '/__bh_bootstrap/status');
          if (r.status === 200) {
            const parsed = JSON.parse(r.body);
            if (parsed.failed || parsed.ready) { status = parsed; break; }
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(status?.failed, true, `[${sc}] MUST fail closed and never activate unverified/unsafe archive`);
      assert.equal(status?.ready, false, `[${sc}] MUST NOT mark installation ready`);
      assert.equal(fs.existsSync(path.join(appDir, 'releases', '1.1.9')), false, `[${sc}] MUST NOT create active release dir`);
    } finally {
      proc.kill('SIGKILL');
      dist.srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Damaged existing installation MUST fail safely and never attempt a fresh install
  const dmgTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-boot-dmg-'));
  const dmgApp = path.join(dmgTmp, 'app');
  fs.mkdirSync(path.join(dmgApp, 'private', 'config'), { recursive: true });
  fs.writeFileSync(path.join(dmgApp, 'private', 'config', 'app.json'), JSON.stringify({ installed: true }));
  const builtDmg = path.join(dmgApp, 'app.cjs');
  execFileSync(process.execPath, [BUILD_TOOL, '--out', builtDmg], { stdio: 'ignore' });
  const dPort = await findFreePort();
  const dProc = spawn(process.execPath, [builtDmg], {
    cwd: dmgApp,
    env: { ...process.env, PORT: String(dPort), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let status: { failed?: boolean; label?: string } | null = null;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await httpGet(dPort, '/__bh_bootstrap/status');
        if (r.status === 200) { status = JSON.parse(r.body); break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status?.failed, true);
    assert.match(status?.label || '', /Recovery required/i);
  } finally {
    dProc.kill('SIGKILL');
    fs.rmSync(dmgTmp, { recursive: true, force: true });
  }
});
