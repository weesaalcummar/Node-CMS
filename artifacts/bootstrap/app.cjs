#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Standalone Single-File Bootstrap Installer
 *
 * Zero external npm dependencies. Uses exclusively built-in Node.js modules.
 * Compatible with Node.js 24/26, Ubuntu Linux x64 glibc, OpenLiteSpeed, OLSPanel,
 * and lsnode.js startup.
 *
 * Security model:
 *   - Embedded Ed25519 trusted public key ONLY (never private keys or PATs).
 *   - HTTPS + restricted origin allowlist for downloads (HTTP allowed only on
 *     loopback 127.0.0.1/localhost when explicitly configured for local testing).
 *   - Verifies Ed25519 manifest signature BEFORE downloading/extracting archive.
 *   - Verifies archive SHA-256 and size limits BEFORE extraction.
 *   - Strict built-in POSIX ustar tar.gz parser: rejects symlinks, hardlinks,
 *     devices, FIFOs, absolute paths, path traversal, and NUL bytes.
 *   - Verifies per-file SHA-256 and rejects unexpected files before activation.
 *   - Never executes downloaded code prior to full cryptographic verification.
 *   - Never treats a damaged existing installation as fresh; never truncates stderr.log.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');

// ---------------------------------------------------------------------------
// Build-time injected configuration (replaced by tools/build-bootstrap-installer.mjs)
// ---------------------------------------------------------------------------
const EMBEDDED_CONFIG = {
  "product": "baskethunt-cms",
  "channel": "stable",
  "manifestUrl": "https://github.com/weesaalcummar/Node-CMS/releases/latest/download/bootstrap-manifest.json",
  "allowedOrigins": [
    "https://github.com",
    "https://objects.githubusercontent.com",
    "https://release-assets.githubusercontent.com"
  ],
  "publicKeyPem": "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAHX5X5O4COSAx7hnsrnDpLTdHB7L69p9IVoch892rTI8=\n-----END PUBLIC KEY-----",
  "publicKeyId": "b347a3fb2b502c2c",
  "maxArchiveBytes": 262144000,
  "maxExtractedBytes": 943718400,
  "maxEntryCount": 50000,
  "minFreeDiskBytes": 536870912,
  "maxRetries": 3,
  "allowLoopbackHttp": false
};

const APP_ROOT = path.resolve(__dirname);
const SHARED_ROOT = process.env.BH_SHARED_ROOT ? path.resolve(process.env.BH_SHARED_ROOT) : path.join(APP_ROOT, 'private');
const CONFIG_DIR = path.join(SHARED_ROOT, 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'app.json');
const RELEASES_ROOT = process.env.BH_RELEASES_ROOT ? path.resolve(process.env.BH_RELEASES_ROOT) : path.join(APP_ROOT, 'releases');
const POINTER_FILE = resolveAuthoritativePointerFile();
const BOOTSTRAP_DIR = path.join(SHARED_ROOT, 'bootstrap');

function resolveAuthoritativePointerFile() {
  if (process.env.BH_POINTER_FILE && process.env.BH_POINTER_FILE.trim()) {
    return path.resolve(process.env.BH_POINTER_FILE.trim());
  }
  const standalonePath = path.join(SHARED_ROOT, 'update-state', 'active-release.json');
  const standardPath = path.join(APP_ROOT, 'current-release.json');
  const hasStandalone = fs.existsSync(standalonePath);
  const hasStandard = fs.existsSync(standardPath);
  if (hasStandard && !hasStandalone) return standardPath;
  if (hasStandalone && !hasStandard) return standalonePath;
  if (hasStandalone && hasStandard) {
    try {
      const a = JSON.parse(fs.readFileSync(standalonePath, 'utf8'));
      const b = JSON.parse(fs.readFileSync(standardPath, 'utf8'));
      const tsA = Date.parse(a && a.activatedAt || '') || 0;
      const tsB = Date.parse(b && b.activatedAt || '') || 0;
      if (tsB > tsA) return standardPath;
    } catch {}
    return standalonePath;
  }
  return standalonePath;
}
const LOCK_FILE = path.join(BOOTSTRAP_DIR, 'install.lock');
const STATE_FILE = path.join(BOOTSTRAP_DIR, 'state.json');
const LOG_DIR = path.join(APP_ROOT, 'log');
const STDERR_LOG = path.join(LOG_DIR, 'stderr.log');

// Earliest possible OpenLiteSpeed / OLSPanel stderr.log initialization.
// Never truncates an existing log file and never crashes if permissions are restricted.
(function ensureStderrLogEarly() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o755 });
    const fd = fs.openSync(STDERR_LOG, 'a', 0o644);
    fs.closeSync(fd);
  } catch {}
})();

function appendStderrLog(message) {
  try {
    fs.appendFileSync(STDERR_LOG, `[${new Date().toISOString()}] ${String(message || '')}\n`, { mode: 0o644 });
  } catch {}
}

// ---------------------------------------------------------------------------
// Utilities & safe logging (never leaks secrets or internal paths to browser)
// ---------------------------------------------------------------------------
function ensureRuntimeDirs() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o755 });
  } catch {}
  try {
    const fd = fs.openSync(STDERR_LOG, 'a', 0o644);
    fs.closeSync(fd);
  } catch {}
  const dirs = [
    SHARED_ROOT,
    CONFIG_DIR,
    path.join(SHARED_ROOT, 'data'),
    path.join(SHARED_ROOT, 'media'),
    path.join(SHARED_ROOT, 'logs'),
    path.join(SHARED_ROOT, 'backups'),
    path.join(SHARED_ROOT, 'plugins'),
    path.join(SHARED_ROOT, 'update-state'),
    BOOTSTRAP_DIR,
    RELEASES_ROOT,
  ];
  for (const d of dirs) {
    try {
      fs.mkdirSync(d, { recursive: true, mode: 0o750 });
    } catch {}
  }
}

function logEvent(level, message, meta) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    scope: 'bootstrap-installer',
    level,
    message,
    ...(meta || {}),
  }) + '\n';
  try {
    fs.appendFileSync(path.join(SHARED_ROOT, 'logs', 'bootstrap.log'), line, { mode: 0o640 });
  } catch {}
  try { process.stdout.write(line); } catch {}
}

function writeJsonAtomic(filePath, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o750 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// Existing installation detection (never misclassify damaged install as fresh)
// ---------------------------------------------------------------------------
function isRealDirInside(baseDir, candidate) {
  const base = path.resolve(baseDir);
  const target = path.resolve(candidate);
  if (!target.startsWith(base + path.sep)) return false;
  try {
    if (fs.lstatSync(target).isSymbolicLink()) return false;
    return fs.realpathSync(target).startsWith(fs.realpathSync(base) + path.sep);
  } catch {
    return false;
  }
}

function resolveActiveRelease() {
  if (fs.existsSync(POINTER_FILE)) {
    try {
      const ptr = JSON.parse(fs.readFileSync(POINTER_FILE, 'utf8'));
      const versionRe = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
      const releaseKey = ptr.activeVersion || ptr.releaseId || ptr.version || null;
      let releaseDir = null;
      if (typeof releaseKey === 'string' && versionRe.test(releaseKey.trim())) {
        const candidate = path.resolve(RELEASES_ROOT, releaseKey.trim());
        if (isRealDirInside(RELEASES_ROOT, candidate)) {
          releaseDir = candidate;
        }
      } else if (typeof ptr.releaseDir === 'string' && ptr.releaseDir.trim()) {
        const candidate = path.resolve(ptr.releaseDir.trim());
        if (isRealDirInside(RELEASES_ROOT, candidate) && versionRe.test(path.basename(candidate))) {
          releaseDir = candidate;
        }
      }
      if (releaseDir && fs.existsSync(path.join(releaseDir, 'dist', 'src', 'server.js'))) {
        return {
          kind: 'versioned',
          releaseDir,
          version: String(ptr.activeVersion || ptr.releaseId || ptr.version || path.basename(releaseDir)),
          previousVersion: (ptr.previousVersion && versionRe.test(String(ptr.previousVersion))) ? String(ptr.previousVersion) : null,
          entryFile: path.join(releaseDir, 'dist', 'src', 'server.js'),
        };
      }
      return { kind: 'damaged', reason: 'Active release pointer exists, but the referenced release runtime files are missing.' };
    } catch {
      return { kind: 'damaged', reason: 'Active release pointer exists but cannot be parsed.' };
    }
  }
  const rootEntry = path.join(APP_ROOT, 'dist', 'src', 'server.js');
  if (fs.existsSync(rootEntry)) {
    return { kind: 'root', releaseDir: APP_ROOT, version: 'root', entryFile: rootEntry };
  }
  // If config or data already exists without runtime files, fail safely!
  if (fs.existsSync(CONFIG_FILE)) {
    return { kind: 'damaged', reason: 'Existing CMS configuration was found, but application runtime files are missing. Refusing to treat as a fresh installation.' };
  }
  if (fs.existsSync(RELEASES_ROOT)) {
    try {
      const entries = fs.readdirSync(RELEASES_ROOT).filter((n) => !n.startsWith('.'));
      if (entries.length > 0) {
        return { kind: 'damaged', reason: 'Existing release directories were found without a valid active release pointer.' };
      }
    } catch {}
  }
  return { kind: 'fresh' };
}

// ---------------------------------------------------------------------------
// Lock management (exclusive atomic create + stale lock reclamation)
// ---------------------------------------------------------------------------
function acquireLock() {
  fs.mkdirSync(BOOTSTRAP_DIR, { recursive: true, mode: 0o750 });
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx', 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        const existing = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
        if (existing.pid && isPidAlive(Number(existing.pid))) {
          return false;
        }
        // Stale lock from dead process — reclaim cleanly
        fs.unlinkSync(LOCK_FILE);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const data = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      if (Number(data.pid) === process.pid) {
        fs.unlinkSync(LOCK_FILE);
      }
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Effective configuration (embedded defaults + optional safe env overrides)
// ---------------------------------------------------------------------------
function readProtectedAuthToken() {
  const envToken = (process.env.BH_BOOTSTRAP_AUTH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  if (envToken) return envToken;
  const authFile = path.join(CONFIG_DIR, 'bootstrap-auth.json');
  if (fs.existsSync(authFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(authFile, 'utf8'));
      const tok = String(parsed.githubToken || parsed.authToken || parsed.token || '').trim();
      if (tok) return tok;
    } catch {}
  }
  return '';
}

function getEffectiveConfig() {
  const manifestUrl = (process.env.BH_BOOTSTRAP_MANIFEST_URL || EMBEDDED_CONFIG.manifestUrl || '').trim();
  const envOrigins = (process.env.BH_BOOTSTRAP_ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const allowedOrigins = envOrigins.length > 0 ? envOrigins : EMBEDDED_CONFIG.allowedOrigins;
  const publicKeyPem = (process.env.BH_BOOTSTRAP_PUBLIC_KEY || EMBEDDED_CONFIG.publicKeyPem || '').trim();
  const allowLoopbackHttp = process.env.BH_BOOTSTRAP_ALLOW_LOOPBACK_HTTP === 'true' || EMBEDDED_CONFIG.allowLoopbackHttp === true;
  const minFreeDiskBytes = process.env.BH_BOOTSTRAP_MIN_FREE_BYTES
    ? Number(process.env.BH_BOOTSTRAP_MIN_FREE_BYTES)
    : EMBEDDED_CONFIG.minFreeDiskBytes;
  return {
    product: EMBEDDED_CONFIG.product,
    channel: EMBEDDED_CONFIG.channel,
    manifestUrl,
    allowedOrigins,
    publicKeyPem,
    maxArchiveBytes: EMBEDDED_CONFIG.maxArchiveBytes,
    maxExtractedBytes: EMBEDDED_CONFIG.maxExtractedBytes,
    maxEntryCount: EMBEDDED_CONFIG.maxEntryCount,
    minFreeDiskBytes,
    maxRetries: EMBEDDED_CONFIG.maxRetries,
    allowLoopbackHttp,
    authToken: readProtectedAuthToken(),
  };
}

function assertAllowedUrl(rawUrl, cfg) {
  const u = new URL(rawUrl);
  const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback && cfg.allowLoopbackHttp)) {
    throw new Error('Only HTTPS download endpoints are permitted.');
  }
  if (cfg.allowedOrigins.length > 0 && !cfg.allowedOrigins.includes(u.origin)) {
    throw new Error(`Download origin is not in the trusted allowlist: ${u.origin}`);
  }
  return u;
}

// ---------------------------------------------------------------------------
// Network fetch with bounded retries, redirect allowlist check & progress
// ---------------------------------------------------------------------------
function downloadToFile(urlStr, destPath, cfg, { maxBytes, onProgress, stripAuth = false } = {}, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = assertAllowedUrl(urlStr, cfg);
    } catch (err) {
      return reject(err);
    }
    const client = parsed.protocol === 'https:' ? https : http;
    const headers = { 'user-agent': 'BasketHunt-Bootstrap/1.1.13' };
    if (cfg.authToken && !stripAuth) {
      headers.authorization = `Bearer ${cfg.authToken}`;
    }
    const req = client.get(parsed, { headers, timeout: 30000 }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error('Too many redirects while downloading release.'));
        const nextUrl = new URL(res.headers.location, parsed).toString();
        const crossOrigin = new URL(nextUrl).origin !== parsed.origin;
        // Strip Authorization on cross-origin redirects (e.g. GitHub -> objects.githubusercontent.com pre-signed URLs)
        return downloadToFile(nextUrl, destPath, cfg, { maxBytes, onProgress, stripAuth: stripAuth || crossOrigin }, redirectsLeft - 1).then(resolve, reject);
      }
      if (code !== 200) {
        res.resume();
        return reject(new Error(`Distribution endpoint returned HTTP ${code}.`));
      }
      const total = Number(res.headers['content-length'] || 0) || null;
      if (total && maxBytes && total > maxBytes) {
        res.resume();
        return reject(new Error('Download exceeds maximum permitted package size.'));
      }
      const out = fs.createWriteStream(destPath, { mode: 0o600 });
      let received = 0;
      let aborted = false;
      res.on('data', (chunk) => {
        if (aborted) return;
        received += chunk.length;
        if (maxBytes && received > maxBytes) {
          aborted = true;
          res.destroy();
          out.destroy();
          try { fs.unlinkSync(destPath); } catch {}
          return reject(new Error('Downloaded bytes exceeded maximum permitted package size.'));
        }
        if (onProgress) onProgress(received, total);
      });
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => resolve({ bytes: received, total }));
      });
      out.on('error', (err) => {
        try { fs.unlinkSync(destPath); } catch {}
        reject(err);
      });
      res.on('error', (err) => {
        out.destroy();
        try { fs.unlinkSync(destPath); } catch {}
        reject(err);
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('Network request timed out while connecting to distribution server.'));
    });
    req.on('error', reject);
  });
}

async function fetchBufferWithRetry(urlStr, cfg, maxBytes) {
  const tmpFile = path.join(BOOTSTRAP_DIR, `meta-${process.pid}-${Date.now()}.tmp`);
  let lastErr;
  for (let attempt = 1; attempt <= cfg.maxRetries; attempt++) {
    try {
      await downloadToFile(urlStr, tmpFile, cfg, { maxBytes });
      const buf = fs.readFileSync(tmpFile);
      try { fs.unlinkSync(tmpFile); } catch {}
      return buf;
    } catch (err) {
      lastErr = err;
      try { fs.unlinkSync(tmpFile); } catch {}
      // Do not retry non-transient policy or 404/401/403 errors
      const msg = err instanceof Error ? err.message : String(err);
      if (/HTTP (401|403|404)|allowlist|HTTPS|permitted/i.test(msg)) break;
      if (attempt < cfg.maxRetries) {
        await new Promise((r) => setTimeout(r, attempt * 500));
      }
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Strict built-in POSIX ustar tar.gz extractor (zero external commands)
// ---------------------------------------------------------------------------
function validateSafeRelPath(rawName) {
  if (!rawName || typeof rawName !== 'string') throw new Error('Invalid empty archive entry path.');
  if (rawName.includes('\0')) throw new Error('Archive entry contains forbidden NUL byte.');
  if (rawName.startsWith('/') || rawName.startsWith('\\') || /^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Archive entry uses forbidden absolute path: ${rawName}`);
  }
  const normalized = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized === '.') return null;
  const parts = normalized.split('/').filter(Boolean);
  for (const p of parts) {
    if (p === '..') throw new Error(`Archive entry attempts path traversal: ${rawName}`);
  }
  return parts.join('/');
}

function readTarString(buf, offset, length) {
  let end = offset;
  const max = offset + length;
  while (end < max && buf[end] !== 0) end++;
  return buf.slice(offset, end).toString('utf8');
}

function readTarOctal(buf, offset, length) {
  const s = readTarString(buf, offset, length).trim();
  if (!s) return 0;
  const v = parseInt(s, 8);
  if (!Number.isFinite(v) || v < 0) throw new Error(`Invalid octal field in tar header: ${s}`);
  return v;
}

function extractTarGzSafely(archivePath, targetDir, limits) {
  const compressed = fs.readFileSync(archivePath);
  const tarBuf = zlib.gunzipSync(compressed, { maxOutputLength: limits.maxExtractedBytes + 16 * 1024 * 1024 });
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o750 });

  let offset = 0;
  let entryCount = 0;
  let extractedBytes = 0;
  let pendingLongName = null;
  const extractedFiles = [];

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Two zero blocks mark end-of-archive
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;

    const rawName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const mode = readTarOctal(header, 100, 8) & 0o777;
    const size = readTarOctal(header, 124, 12);
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    offset += 512;

    if (offset + size > tarBuf.length) {
      throw new Error('Truncated tar archive entry.');
    }
    const data = tarBuf.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    // GNU long filename extension
    if (typeFlag === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    // Skip POSIX pax headers safely
    if (typeFlag === 'x' || typeFlag === 'g') {
      const text = data.toString('utf8');
      const m = /\d+\spath=([^\n]+)\n/.exec(text);
      if (m && typeFlag === 'x') pendingLongName = m[1];
      continue;
    }

    // Strictly reject symlinks, hardlinks, devices, FIFOs
    if (typeFlag === '1' || typeFlag === '2' || typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new Error(`Archive contains forbidden entry type (${typeFlag}). Symlinks and special files are rejected.`);
    }

    const fullRawName = pendingLongName || (prefix ? `${prefix}/${rawName}` : rawName);
    pendingLongName = null;
    const rel = validateSafeRelPath(fullRawName);
    if (!rel) continue;

    entryCount++;
    if (entryCount > limits.maxEntryCount) {
      throw new Error('Archive exceeds maximum permitted file count.');
    }

    const destPath = path.resolve(targetDir, rel);
    if (!destPath.startsWith(path.resolve(targetDir) + path.sep)) {
      throw new Error(`Archive entry escapes extraction directory: ${rel}`);
    }

    if (typeFlag === '5') {
      fs.mkdirSync(destPath, { recursive: true, mode: 0o750 });
      continue;
    }
    if (typeFlag !== '0') {
      throw new Error(`Unsupported tar entry type (${typeFlag}) for ${rel}.`);
    }

    extractedBytes += size;
    if (extractedBytes > limits.maxExtractedBytes) {
      throw new Error('Extracted package exceeds maximum permitted total size.');
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o750 });
    fs.writeFileSync(destPath, data, { mode: mode ? (mode & 0o755) : 0o644 });
    extractedFiles.push(rel);
  }
  return { entryCount, extractedBytes, extractedFiles };
}

// ---------------------------------------------------------------------------
// Progress state & branded lightweight HTML progress page
// ---------------------------------------------------------------------------
const state = {
  stage: 'initializing',
  label: 'Checking server compatibility',
  percent: 5,
  downloadedBytes: 0,
  totalBytes: null,
  ready: false,
  failed: false,
  errorPublicMessage: null,
  redirectTo: '/install',
  updatedAt: new Date().toISOString(),
};

function updateState(patch) {
  Object.assign(state, patch, { updatedAt: new Date().toISOString() });
  try { writeJsonAtomic(STATE_FILE, state, 0o600); } catch {}
}

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderProgressPage() {
  const errBlock = state.failed
    ? `<div style="margin-top:16px;padding:12px 14px;border-radius:8px;background:#fef2f2;border:1px solid #fecaca;color:#991b1b;font-size:13px;">
         <strong>Setup could not complete</strong>
         <div style="margin-top:4px;">${escapeHtml(state.errorPublicMessage || 'An unexpected setup issue occurred. Please check server permissions, network access, and disk space, then restart the Node.js application.')}</div>
       </div>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>BasketHunt Enterprise CMS — Installing</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:20px;box-sizing:border-box}
  .card{width:100%;max-width:440px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;box-shadow:0 8px 24px rgba(15,23,42,.06)}
  .brand{font-size:22px;font-weight:700;letter-spacing:-.02em;text-align:center;margin-bottom:6px}
  .brand span{color:#f97316}
  .sub{font-size:13px;color:#64748b;text-align:center;margin-bottom:24px}
  .stage{font-size:14px;font-weight:500;margin-bottom:8px;display:flex;justify-content:space-between}
  .bar{height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden}
  .fill{height:100%;background:#f97316;width:${Number(state.percent) || 5}%;transition:width .35s ease}
  .handoff{margin-top:16px;text-align:center}
  .handoff-note{font-size:13px;color:#475569;margin:0 0 12px}
  .btn-continue{display:inline-flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:10px 16px;border:0;border-radius:8px;background:#f97316;color:#fff;font-size:14px;font-weight:600;cursor:pointer;text-decoration:none;box-sizing:border-box;transition:background-color .15s ease}
  .btn-continue:hover{background:#ea580c}
  .btn-continue:focus-visible{outline:2px solid #f97316;outline-offset:2px}
  .retry-msg{margin-top:10px;font-size:12px;color:#9a3412;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:8px 10px}
  .foot{margin-top:20px;font-size:12px;color:#94a3b8;text-align:center}
</style>
</head>
<body>
  <div class="card">
    <div class="brand"><img src="data:image/png;base64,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" alt="BasketHunt" width="165" height="32" style="display:inline-block;width:165px;height:auto;" /></div>
    <div class="sub">Enterprise CMS Bootstrap Installer</div>
    <div class="stage"><span id="lbl">${escapeHtml(state.label)}</span><span id="pct">${Number(state.percent) || 5}%</span></div>
    <div class="bar"><div class="fill" id="fill"></div></div>
    <div id="handoff" class="handoff" style="display:${state.ready ? 'block' : 'none'}">
      <p id="handoff-note" class="handoff-note">Opening the installation wizard...</p>
      <a id="btn-continue" href="${escapeHtml(state.redirectTo || '/install')}" class="btn-continue">Continue Installation</a>
      <div id="retry-msg" class="retry-msg" style="display:none"></div>
    </div>
    ${errBlock}
    <div class="foot">This page updates automatically and redirects once ready.</div>
  </div>
  <script>
    (function(){
      var pollTimer = null;
      var inFlight = false;
      var stopped = false;
      var redirecting = false;
      var handoffMode = ${state.ready ? 'true' : 'false'};
      var handoffStartedAt = ${state.ready ? 'Date.now()' : '0'};
      var targetUrl = ${JSON.stringify(state.redirectTo || '/install')};
      var HANDOFF_TIMEOUT_MS = 45000;

      function schedule(fn, ms) {
        if (stopped || redirecting) return;
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        pollTimer = setTimeout(fn, ms);
      }

      function setReadyUI(note) {
        var l = document.getElementById('lbl');
        var p = document.getElementById('pct');
        var f = document.getElementById('fill');
        var h = document.getElementById('handoff');
        var n = document.getElementById('handoff-note');
        var btn = document.getElementById('btn-continue');
        if (l) l.textContent = 'Installation ready';
        if (p) p.textContent = '100%';
        if (f) f.style.width = '100%';
        if (h) h.style.display = 'block';
        if (n && note) n.textContent = note;
        if (btn) btn.setAttribute('href', targetUrl);
      }

      function showRetry(msg) {
        var r = document.getElementById('retry-msg');
        if (r) {
          r.textContent = msg;
          r.style.display = 'block';
        }
      }

      function redirectNow() {
        if (redirecting) return;
        redirecting = true;
        stopped = true;
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        if (window.location.pathname !== targetUrl) {
          window.location.replace(targetUrl);
        }
      }

      function checkCmsLivez() {
        return fetch('/livez', { cache: 'no-store' })
          .then(function(r) {
            if (!r.ok) return false;
            return r.json().then(function(j) {
              return Boolean(j && j.status === 'alive');
            }).catch(function() { return false; });
          })
          .catch(function() { return false; });
      }

      function enterHandoff(note) {
        if (!handoffMode) {
          handoffMode = true;
          handoffStartedAt = Date.now();
        }
        setReadyUI(note || 'Opening the installation wizard...');
        schedule(pollLivez, 500);
      }

      function pollLivez() {
        if (stopped || redirecting || inFlight) return;
        if (Date.now() - handoffStartedAt > HANDOFF_TIMEOUT_MS) {
          showRetry('Automatic redirection timed out while waiting for the CMS to respond. Click Continue Installation below to open the wizard.');
          return;
        }
        inFlight = true;
        checkCmsLivez()
          .then(function(alive) {
            inFlight = false;
            if (alive) {
              redirectNow();
              return;
            }
            schedule(pollLivez, 700);
          })
          .catch(function() {
            inFlight = false;
            schedule(pollLivez, 900);
          });
      }

      function pollStatus() {
        if (stopped || redirecting || inFlight) return;
        if (handoffMode) { pollLivez(); return; }
        inFlight = true;
        fetch('/__bh_bootstrap/status', { cache: 'no-store' })
          .then(function(r) {
            if (!r.ok) {
              return checkCmsLivez().then(function(alive) {
                inFlight = false;
                if (alive) { redirectNow(); return; }
                enterHandoff('Opening the installation wizard...');
              });
            }
            return r.json().then(function(s) {
              inFlight = false;
              var l = document.getElementById('lbl');
              var p = document.getElementById('pct');
              var f = document.getElementById('fill');
              if (s.redirectTo) targetUrl = s.redirectTo;
              if (l && s.label) l.textContent = s.label;
              if (p) p.textContent = (s.percent || 0) + '%';
              if (f) f.style.width = (s.percent || 0) + '%';
              if (s.failed) {
                stopped = true;
                return;
              }
              if (s.ready) {
                setReadyUI('Opening the installation wizard...');
                handoffMode = true;
                handoffStartedAt = Date.now();
                checkCmsLivez().then(function(alive) {
                  if (alive) { redirectNow(); return; }
                  schedule(pollLivez, 500);
                });
                return;
              }
              schedule(pollStatus, 700);
            }).catch(function() {
              checkCmsLivez().then(function(alive) {
                inFlight = false;
                if (alive) { redirectNow(); return; }
                enterHandoff('Opening the installation wizard...');
              });
            });
          })
          .catch(function() {
            checkCmsLivez().then(function(alive) {
              inFlight = false;
              if (alive) { redirectNow(); return; }
              enterHandoff('Opening the installation wizard...');
            });
          });
      }

      var continueBtn = document.getElementById('btn-continue');
      if (continueBtn) {
        continueBtn.addEventListener('click', function(ev) {
          ev.preventDefault();
          var r = document.getElementById('retry-msg');
          if (r) r.style.display = 'none';
          checkCmsLivez().then(function(alive) {
            if (alive) {
              redirectNow();
            } else {
              handoffStartedAt = Date.now();
              showRetry('The CMS is still starting up. Retrying automatically...');
              if (!handoffMode) {
                handoffMode = true;
              }
              stopped = false;
              schedule(pollLivez, 700);
            }
          });
        });
      }

      if (handoffMode) {
        setReadyUI('Opening the installation wizard...');
        pollLivez();
      } else {
        pollStatus();
      }
    })();
  </script>
</body>
</html>`;
}

function startStatusServer(host, port) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/__bh_bootstrap/status') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({
          stage: state.stage,
          label: state.label,
          percent: state.percent,
          downloadedBytes: state.downloadedBytes,
          totalBytes: state.totalBytes,
          ready: state.ready,
          failed: state.failed,
          errorPublicMessage: state.errorPublicMessage,
          redirectTo: state.redirectTo,
        }));
        return;
      }
      if (urlPath === '/livez' || urlPath === '/health') {
        res.writeHead(state.failed ? 503 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: state.failed ? 'error' : 'bootstrapping', stage: state.stage, ready: state.ready }));
        return;
      }
      res.writeHead(state.failed ? 503 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderProgressPage());
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.forceClose = () => new Promise((done) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          done();
        }
      };
      const timer = setTimeout(finish, 1500);
      if (typeof timer.unref === 'function') timer.unref();
      server.close(() => {
        clearTimeout(timer);
        finish();
      });
      if (typeof server.closeAllConnections === 'function') {
        try { server.closeAllConnections(); } catch {}
      }
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
    });
    server.on('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

// ---------------------------------------------------------------------------
// Core Bootstrap Installation Pipeline
// ---------------------------------------------------------------------------
async function performFreshInstall(cfg) {
  // 1. Runtime & OS compatibility check
  updateState({ stage: 'checking', label: 'Checking server compatibility', percent: 10 });
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    throw new Error(`Node.js ${process.versions.node} is unsupported. Please select Node.js 24 or 26.`);
  }
  if (!cfg.manifestUrl) {
    throw new Error('Distribution endpoint is not configured in this bootstrap file.');
  }
  if (!cfg.publicKeyPem || !cfg.publicKeyPem.includes('BEGIN PUBLIC KEY')) {
    throw new Error('Trusted publisher public key is not configured in this bootstrap file.');
  }

  // 2. Filesystem permission & disk space check
  fs.accessSync(APP_ROOT, fs.constants.R_OK | fs.constants.W_OK);
  if (typeof fs.statfsSync === 'function' && cfg.minFreeDiskBytes > 0) {
    const st = fs.statfsSync(APP_ROOT);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(freeBytes) && freeBytes < cfg.minFreeDiskBytes) {
      throw new Error('Insufficient free disk space to install BasketHunt Enterprise CMS.');
    }
  }

  // 3. Fetch manifest & Ed25519 signature
  updateState({ stage: 'connecting', label: 'Connecting to BasketHunt distribution', percent: 20 });
  const sigUrl = `${cfg.manifestUrl}.sig`;
  const manifestBytes = await fetchBufferWithRetry(cfg.manifestUrl, cfg, 2 * 1024 * 1024);
  const sigBytes = await fetchBufferWithRetry(sigUrl, cfg, 8192);

  // 4. Verify publisher signature BEFORE downloading or extracting anything!
  const pubKey = crypto.createPublicKey(cfg.publicKeyPem);
  const sigBuf = Buffer.from(sigBytes.toString('utf8').trim(), 'base64');
  const sigOk = crypto.verify(null, manifestBytes, pubKey, sigBuf);
  if (!sigOk) {
    throw new Error('Release manifest signature verification failed. Installation aborted.');
  }

  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.product !== cfg.product) {
    throw new Error('Release manifest product mismatch.');
  }
  if (manifest.channel !== 'stable') {
    throw new Error('Only stable releases may be installed automatically.');
  }
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1) {
    throw new Error('Unsupported release manifest schema version.');
  }
  if (manifest.version && !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(String(manifest.version))) {
    throw new Error('Release manifest contains an invalid version.');
  }
  if (manifest.os && manifest.os === 'linux' && process.platform === 'linux' && manifest.arch && manifest.arch !== process.arch) {
    throw new Error(`Release archive architecture (${manifest.arch}) does not match server (${process.arch}).`);
  }
  if (manifest.signingKeyId && EMBEDDED_CONFIG.publicKeyId && manifest.signingKeyId !== EMBEDDED_CONFIG.publicKeyId) {
    throw new Error('Release manifest signing key identifier mismatch.');
  }
  if (manifest.format !== 'tar.gz' || !manifest.archiveUrl || !/^[a-f0-9]{64}$/.test(manifest.archiveSha256 || '')) {
    throw new Error('Release manifest format or integrity metadata is invalid.');
  }
  if (manifest.archiveBytes && manifest.archiveBytes > cfg.maxArchiveBytes) {
    throw new Error('Release archive size exceeds maximum permitted limit.');
  }

  // 5. Download release archive into isolated temp file
  updateState({ stage: 'downloading', label: `Downloading CMS v${manifest.version}`, percent: 30 });
  const stageId = `${manifest.version}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const tmpArchive = path.join(BOOTSTRAP_DIR, `download-${stageId}.tar.gz`);
  const tmpExtractDir = path.join(BOOTSTRAP_DIR, `extract-${stageId}`);

  try {
    let lastErr;
    for (let attempt = 1; attempt <= cfg.maxRetries; attempt++) {
      try {
        await downloadToFile(manifest.archiveUrl, tmpArchive, cfg, {
          maxBytes: cfg.maxArchiveBytes,
          onProgress: (received, total) => {
            const frac = total ? Math.min(1, received / total) : 0.5;
            updateState({
              downloadedBytes: received,
              totalBytes: total,
              percent: Math.round(30 + frac * 35),
            });
          },
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        try { fs.unlinkSync(tmpArchive); } catch {}
        if (attempt < cfg.maxRetries) await new Promise((r) => setTimeout(r, attempt * 500));
      }
    }
    if (lastErr) throw lastErr;

    // 6. Verify archive SHA-256 BEFORE extraction
    updateState({ stage: 'verifying', label: 'Verifying package integrity', percent: 70 });
    const actualArchiveSha = await sha256File(tmpArchive);
    if (actualArchiveSha !== manifest.archiveSha256) {
      throw new Error('Downloaded archive SHA-256 checksum mismatch. Installation aborted.');
    }

    // 7. Extract securely using built-in POSIX ustar tar.gz parser
    updateState({ stage: 'extracting', label: 'Preparing application files', percent: 80 });
    const { extractedFiles } = extractTarGzSafely(tmpArchive, tmpExtractDir, {
      maxExtractedBytes: cfg.maxExtractedBytes,
      maxEntryCount: cfg.maxEntryCount,
    });

    // 8. Verify every extracted file against signed manifest file list
    if (Array.isArray(manifest.files) && manifest.files.length > 0) {
      const expectedMap = new Map();
      for (const f of manifest.files) {
        if (!f || !f.path || !/^[a-f0-9]{64}$/.test(f.sha256 || '')) {
          throw new Error('Release manifest contains malformed file integrity entry.');
        }
        expectedMap.set(f.path, f.sha256);
      }
      for (const rel of extractedFiles) {
        if (!expectedMap.has(rel)) {
          throw new Error(`Archive contains unexpected file not in signed manifest: ${rel}`);
        }
      }
      for (const [rel, expectedSha] of expectedMap.entries()) {
        const diskPath = path.join(tmpExtractDir, rel);
        if (!fs.existsSync(diskPath) || fs.lstatSync(diskPath).isSymbolicLink()) {
          throw new Error(`Missing or unsafe file declared in signed manifest: ${rel}`);
        }
        const actualSha = await sha256File(diskPath);
        if (actualSha !== expectedSha) {
          throw new Error(`SHA-256 mismatch for extracted file: ${rel}`);
        }
      }
    }

    // 9. Validate required runtime files
    const required = ['dist/src/server.js', 'package.json'];
    for (const rel of required) {
      if (!fs.existsSync(path.join(tmpExtractDir, rel))) {
        throw new Error(`Extracted release is missing required runtime file: ${rel}`);
      }
    }

    // 10. Atomic activation into releases/<version>
    updateState({ stage: 'initializing', label: 'Initializing CMS', percent: 92 });
    const targetReleaseDir = path.join(RELEASES_ROOT, String(manifest.version));
    if (fs.existsSync(targetReleaseDir)) {
      throw new Error(`Release directory ${manifest.version} already exists; refusing to overwrite.`);
    }
    fs.renameSync(tmpExtractDir, targetReleaseDir);

    writeJsonAtomic(POINTER_FILE, {
      activeVersion: manifest.version,
      previousVersion: null,
      version: manifest.version,
      releaseId: manifest.version,
      releaseDir: targetReleaseDir,
      activatedAt: new Date().toISOString(),
      source: 'bootstrap-installer',
      archiveSha256: actualArchiveSha,
    }, 0o600);

    updateState({ stage: 'ready', label: 'Installation ready', percent: 100, ready: true, redirectTo: '/install' });
    logEvent('info', 'Bootstrap installation completed successfully', { version: manifest.version });
    return { releaseDir: targetReleaseDir, entryFile: path.join(targetReleaseDir, 'dist', 'src', 'server.js'), version: manifest.version };
  } finally {
    try { if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive); } catch {}
    try { if (fs.existsSync(tmpExtractDir)) fs.rmSync(tmpExtractDir, { recursive: true, force: true }); } catch {}
  }
}

function supervisorSupportsContract(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const src = fs.readFileSync(filePath, 'utf8');
    return /export\s+(?:async\s+)?function\s+runSupervisor\b/.test(src);
  } catch {
    return false;
  }
}

async function runBuiltinRecoverySupervisor(initialRelease) {
  const RESTART_MARKER = path.join(SHARED_ROOT, 'update-state', 'restart.request');
  const FALLBACK_MAINT = Buffer.from(
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>System Update · BasketHunt</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#f8fafc;color:#0f172a;padding:24px;text-align:center"><div><h1 style="font-size:22px;margin:0 0 8px">We\'re making BasketHunt better.</h1><p style="color:#64748b;margin:0">We\'re performing a system update. We\'ll be back shortly.</p></div></body></html>'
  );
  let activeServer = null;
  let inflight = 0;
  let restartInProgress = false;
  let shutdownRequested = false;
  const failedVersions = new Set();

  function getMaintBuf() {
    const rel = resolveActiveRelease();
    const candidates = [];
    if (rel && rel.releaseDir) {
      candidates.push(path.join(rel.releaseDir, 'dist', 'views', 'errors', 'maintenance.njk'));
      candidates.push(path.join(rel.releaseDir, 'views', 'errors', 'maintenance.njk'));
    }
    candidates.push(path.join(APP_ROOT, 'dist', 'views', 'errors', 'maintenance.njk'));
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return fs.readFileSync(c); } catch {}
    }
    return FALLBACK_MAINT;
  }

  const listener = http.createServer((req, res) => {
    if (restartInProgress || !activeServer) {
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '10' });
      res.end(getMaintBuf());
      return;
    }
    inflight++;
    res.once('close', () => { inflight--; });
    activeServer.app.server.emit('request', req, res);
  });

  function reconcileRollbackMarker(failedVer, recoveredVer) {
    try {
      const pendingFile = path.join(SHARED_ROOT, 'update-state', 'pending-maintenance-clear.json');
      if (fs.existsSync(pendingFile)) {
        const meta = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
        if (meta && meta.targetId === failedVer) {
          writeJsonAtomic(pendingFile, { ...meta, targetId: recoveredVer, recoveredFrom: failedVer, action: 'auto-rollback', updatedAt: new Date().toISOString() }, 0o640);
        }
      }
    } catch {}
  }

  async function startRelease(rel, attemptRollback = true) {
    process.env.BH_APP_ROOT = APP_ROOT;
    process.env.BH_SHARED_ROOT = SHARED_ROOT;
    process.env.BH_RELEASES_ROOT = RELEASES_ROOT;
    process.env.BH_RELEASE_DIR = rel.releaseDir;
    process.env.BH_POINTER_FILE = POINTER_FILE;

    logEvent('info', 'Starting BasketHunt CMS release (recovery supervisor)', { version: rel.version, entryFile: rel.entryFile });
    try {
      const url = `${pathToFileURL(rel.entryFile).href}?boot=${Date.now()}`;
      const mod = await import(url);
      if (typeof mod.startServer !== 'function') throw new Error('Release server module missing startServer()');
      activeServer = await mod.startServer({
        supervised: true,
        appRoot: APP_ROOT,
        releaseDir: rel.releaseDir,
        sharedRoot: SHARED_ROOT,
        releasesRoot: RELEASES_ROOT,
        pointerFile: POINTER_FILE,
        requestReload: () => fs.existsSync(RESTART_MARKER) && triggerReload('in-app'),
      });
      failedVersions.delete(rel.version);
      logEvent('info', 'Release started and healthy (recovery supervisor)', { version: rel.version });
      return Boolean(activeServer && activeServer.app && activeServer.app.server);
    } catch (err) {
      failedVersions.add(rel.version);
      const errMsg = err instanceof Error ? err.message : String(err);
      logEvent('error', 'Release failed to start (recovery supervisor)', { version: rel.version, error: errMsg });
      if (attemptRollback && rel.previousVersion && !failedVersions.has(rel.previousVersion)) {
        const prevDir = path.resolve(RELEASES_ROOT, rel.previousVersion);
        const prevEntry = path.join(prevDir, 'dist', 'src', 'server.js');
        if (isRealDirInside(RELEASES_ROOT, prevDir) && fs.existsSync(prevEntry)) {
          logEvent('warn', 'Rolling back to previous verified release', { from: rel.version, to: rel.previousVersion });
          writeJsonAtomic(POINTER_FILE, {
            activeVersion: rel.previousVersion,
            previousVersion: rel.version,
            activatedAt: new Date().toISOString(),
            rolledBackAt: new Date().toISOString(),
            rollbackReason: `Startup failure in ${rel.version}: ${errMsg}`,
          }, 0o640);
          reconcileRollbackMarker(rel.version, rel.previousVersion);
          return await startRelease({ kind: 'versioned', releaseDir: prevDir, version: rel.previousVersion, previousVersion: rel.version, entryFile: prevEntry }, false);
        }
      }
      process.exit(1);
    }
  }

  async function stopActive() {
    if (!activeServer) return;
    try {
      if (typeof activeServer.close === 'function') {
        await Promise.race([
          activeServer.close(),
          new Promise((_, reject) => {
            const t = setTimeout(() => reject(new Error('Close timed out')), 10000);
            if (t.unref) t.unref();
          }),
        ]);
      }
    } catch {}
    activeServer = null;
  }

  async function triggerReload(reason) {
    if (restartInProgress || shutdownRequested) return;
    restartInProgress = true;
    logEvent('info', 'Reloading CMS application (recovery supervisor)', { reason });
    try {
      const deadline = Date.now() + 15000;
      while (inflight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      await stopActive();
      try { if (fs.existsSync(RESTART_MARKER)) fs.unlinkSync(RESTART_MARKER); } catch {}
      const next = resolveActiveRelease();
      if (next.kind === 'versioned' || next.kind === 'root') {
        await startRelease(next, true);
      } else {
        throw new Error(next.reason || 'Next release missing');
      }
    } finally {
      restartInProgress = false;
    }
  }

  const pollTimer = setInterval(() => {
    if (shutdownRequested || restartInProgress) return;
    if (fs.existsSync(RESTART_MARKER)) {
      triggerReload('restart-marker').catch((err) => logEvent('error', 'Reload failed', { error: err.message }));
    }
  }, 1000);
  if (pollTimer.unref) pollTimer.unref();

  async function shutdown(signal) {
    if (shutdownRequested) return;
    shutdownRequested = true;
    clearInterval(pollTimer);
    listener.close();
    logEvent('info', 'Shutting down gracefully (recovery supervisor)', { signal });
    await stopActive();
    process.exit(0);
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  const hasProxyServer = await startRelease(initialRelease, true);
  if (!hasProxyServer) {
    // Legacy/standalone startServer() bound its own listener directly; avoid EADDRINUSE.
    clearInterval(pollTimer);
    return;
  }
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    const socket = process.env.SOCKET_PATH && process.env.SOCKET_PATH.trim();
    if (socket) {
      try { if (fs.existsSync(socket)) fs.unlinkSync(socket); } catch {}
      listener.listen(socket, () => resolve());
    } else {
      listener.listen(Number(process.env.PORT || 3000), process.env.HOST || '0.0.0.0', () => resolve());
    }
  });
}

async function launchInstalledCms(release) {
  process.env.BH_APP_ROOT = APP_ROOT;
  process.env.BH_SHARED_ROOT = SHARED_ROOT;
  process.env.BH_RELEASE_DIR = release.releaseDir;
  process.env.BH_RELEASES_ROOT = RELEASES_ROOT;
  process.env.BH_POINTER_FILE = POINTER_FILE;
  process.env.BH_SUPERVISOR_NO_AUTOSTART = 'true';

  // Prefer a supervisor that implements the deterministic runSupervisor() contract.
  // Never import a legacy pre-v1.1.19 nested supervisor that auto-starts on import
  // and overwrites BH_APP_ROOT / BH_POINTER_FILE.
  const supervisorCandidates = [
    path.join(release.releaseDir, 'bootstrap', 'supervisor.mjs'),
    path.join(APP_ROOT, 'bootstrap', 'supervisor.mjs'),
  ];
  const supervisorFile = supervisorCandidates.find((p) => supervisorSupportsContract(p));
  if (supervisorFile) {
    logEvent('info', 'Launching installed BasketHunt CMS via supervisor', {
      version: release.version,
      supervisor: supervisorFile,
    });
    const sup = await import(pathToFileURL(supervisorFile).href);
    await sup.runSupervisor({
      appRoot: APP_ROOT,
      sharedRoot: SHARED_ROOT,
      releasesRoot: RELEASES_ROOT,
      pointerFile: POINTER_FILE,
    });
    return;
  }

  logEvent('info', 'Launching installed BasketHunt CMS via built-in recovery supervisor', {
    version: release.version,
  });
  await runBuiltinRecoverySupervisor(release);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
async function main() {
  ensureRuntimeDirs();

  // Fast path: existing valid installation launches directly with ZERO network access
  const detected = resolveActiveRelease();
  if (detected.kind === 'versioned' || detected.kind === 'root') {
    await launchInstalledCms(detected);
    return;
  }

  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3000);

  if (detected.kind === 'damaged') {
    updateState({
      stage: 'error',
      label: 'Recovery required',
      percent: 0,
      failed: true,
      errorPublicMessage: 'An existing CMS installation was detected, but some application files are missing or corrupted. To protect your data, automatic reinstallation was blocked. Please restore from backup or contact support.',
    });
    logEvent('error', 'Damaged existing installation detected; refusing fresh install', { reason: detected.reason });
    await startStatusServer(host, port);
    return;
  }

  // Fresh installation path
  const statusServer = await startStatusServer(host, port);
  if (!acquireLock()) {
    updateState({
      stage: 'waiting',
      label: 'Another setup process is already running',
      percent: 15,
      failed: true,
      errorPublicMessage: 'An installation is already in progress. Please wait a moment and refresh this page.',
    });
    return;
  }

  try {
    const cfg = getEffectiveConfig();
    const installed = await performFreshInstall(cfg);
    releaseLock();
    // Brief pause so browser polling catches ready=true cleanly before handoff
    await new Promise((r) => setTimeout(r, 1200));
    await statusServer.forceClose();
    await launchInstalledCms(installed);
  } catch (err) {
    releaseLock();
    const msg = err instanceof Error ? err.message : 'Installation failed.';
    appendStderrLog(`bootstrap-installer error: ${msg}`);
    logEvent('error', 'Bootstrap installation failed', { error: msg });
    updateState({
      stage: 'error',
      label: 'Installation could not complete',
      failed: true,
      errorPublicMessage: 'The CMS package could not be downloaded or verified safely. Please check your network access, available disk space, and directory permissions, then restart the application.',
    });
  }
}

process.on('uncaughtException', (err) => {
  appendStderrLog(`uncaughtException: ${err && err.message ? err.message : String(err)}`);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  appendStderrLog(`unhandledRejection: ${err && err.message ? err.message : String(err)}`);
});

main().catch((err) => {
  try {
    const msg = err instanceof Error ? err.message : String(err);
    appendStderrLog(`fatal bootstrap error: ${msg}`);
    logEvent('error', 'Fatal bootstrap error', { error: msg });
  } catch {}
  process.exit(1);
});
