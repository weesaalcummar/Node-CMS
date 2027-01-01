/**
 * BasketHunt Enterprise CMS - Stable Release Supervisor & Recovery Bootstrap
 *
 * Remains stable outside replaceable release directories. Supports two modes:
 * 1. Release-managed layout: reads current-release.json and loads releases/<version>/dist/src/server.js
 *    with automatic rollback to previousVersion if startup crashes repeatedly.
 * 2. Single-directory production layout: loads dist/src/server.js directly when releases/ is empty.
 *
 * Supports graceful application-specific reload via a watched restart marker file
 * (shared/update-state/restart.request) so OpenLiteSpeed / standard hosts do not need
 * a server-wide restart or PM2 during ordinary CMS updates.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const SHARED_ROOT = process.env.BH_SHARED_ROOT
  ? path.resolve(process.env.BH_SHARED_ROOT)
  : fs.existsSync(path.join(ROOT_DIR, 'shared'))
    ? path.join(ROOT_DIR, 'shared')
    : path.join(ROOT_DIR, 'private');

const RELEASES_ROOT = process.env.BH_RELEASES_ROOT
  ? path.resolve(process.env.BH_RELEASES_ROOT)
  : path.join(ROOT_DIR, 'releases');

const POINTER_FILE = path.join(ROOT_DIR, 'current-release.json');
const RESTART_MARKER = path.join(SHARED_ROOT, 'update-state', 'restart.request');
const BOOT_LOG_FILE = path.join(SHARED_ROOT, 'logs', 'bootstrap.log');

function sanitizeBootstrapText(input) {
  let out = String(input || '');
  out = out.replace(/(password|passwd|secret|token|cookie|authorization)\s*[:=]\s*(['"]?)[^'"\s,;]+(\2)/gi, '$1=[REDACTED]');
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  return out;
}

function ensureRuntimeDirs() {
  const dirs = [
    path.join(ROOT_DIR, 'log'),
    RELEASES_ROOT,
    SHARED_ROOT,
    path.join(SHARED_ROOT, 'config'),
    path.join(SHARED_ROOT, 'storage'),
    path.join(SHARED_ROOT, 'logs'),
    path.join(SHARED_ROOT, 'cache'),
    path.join(SHARED_ROOT, 'tmp'),
    path.join(SHARED_ROOT, 'temporary'),
    path.join(SHARED_ROOT, 'backups'),
    path.join(SHARED_ROOT, 'updates'),
    path.join(SHARED_ROOT, 'migrations'),
    path.join(SHARED_ROOT, 'update-state'),
  ];
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    } catch {
      // Non-fatal if host pre-created read-only parent mount
    }
  }
  const stderrPath = path.join(ROOT_DIR, 'log', 'stderr.log');
  try {
    if (!fs.existsSync(stderrPath)) {
      const fd = fs.openSync(stderrPath, 'a', 0o640);
      fs.closeSync(fd);
    }
  } catch {
    // Non-fatal
  }
}

function logBootstrap(level, message, meta = {}) {
  const safeMeta = {};
  for (const [k, v] of Object.entries(meta)) {
    safeMeta[k] = typeof v === 'string' ? sanitizeBootstrapText(v) : v;
  }
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    scope: 'bootstrap',
    level,
    message: sanitizeBootstrapText(message),
    ...safeMeta,
  });
  if (level === 'error') {
    console.error(entry);
  } else {
    console.log(entry);
  }
  try {
    fs.mkdirSync(path.dirname(BOOT_LOG_FILE), { recursive: true, mode: 0o750 });
    fs.appendFileSync(BOOT_LOG_FILE, entry + '\n', { mode: 0o640 });
  } catch {
    // Do not crash bootstrap on log write error
  }
}

ensureRuntimeDirs();

function readPointer() {
  if (!fs.existsSync(POINTER_FILE)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(POINTER_FILE, 'utf8'));
    if (typeof raw?.activeVersion === 'string') return raw;
    return null;
  } catch (err) {
    logBootstrap('error', 'Failed to parse current-release.json', { error: err.message });
    return null;
  }
}

function writePointerAtomic(data) {
  const tmp = `${POINTER_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o640 });
  fs.renameSync(tmp, POINTER_FILE);
}

function isSafeVersionDir(version) {
  return typeof version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version);
}

function resolveReleaseEntry(version) {
  if (!isSafeVersionDir(version)) return null;
  const releaseDir = path.resolve(RELEASES_ROOT, version);
  if (!releaseDir.startsWith(RELEASES_ROOT + path.sep)) return null;
  const candidates = [
    path.join(releaseDir, 'dist', 'src', 'server.js'),
    path.join(releaseDir, 'src', 'server.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { releaseDir, entryFile: candidate };
    }
  }
  return null;
}

function resolveDefaultEntry() {
  const candidates = [
    { releaseDir: ROOT_DIR, entryFile: path.join(ROOT_DIR, 'dist', 'src', 'server.js') },
    { releaseDir: ROOT_DIR, entryFile: path.join(ROOT_DIR, 'src', 'server.js') },
  ];
  for (const c of candidates) {
    if (fs.existsSync(c.entryFile)) return c;
  }
  return null;
}

// Retain the public listener across Fastify instance changes, including Unix sockets.
let cachedMaintPath = '';
let cachedMaintMtime = 0;
let cachedMaintBuf = Buffer.from(
  "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>System Update · BasketHunt</title></head><body style=\"margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#f8fafc;color:#0f172a;padding:24px;text-align:center\"><div><div style=\"margin-bottom:20px\"><img src=\"data:image/png;base64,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\" alt=\"BasketHunt\" width=\"165\" height=\"32\" style=\"display:inline-block;width:165px;height:auto;\" /></div><h1 style=\"font-size:22px;margin:0 0 8px\">We're making BasketHunt better.</h1><p style=\"color:#64748b;margin:0\">We're performing a system update. We'll be back shortly.</p></div></body></html>"
);

function getMaintenancePageBuffer() {
  const candidates = [];
  const pointer = readPointer();
  if (pointer && isSafeVersionDir(pointer.activeVersion)) {
    const releaseDir = path.resolve(RELEASES_ROOT, pointer.activeVersion);
    if (releaseDir.startsWith(RELEASES_ROOT + path.sep)) {
      candidates.push(path.join(releaseDir, 'dist', 'views', 'errors', 'maintenance.njk'));
      candidates.push(path.join(releaseDir, 'views', 'errors', 'maintenance.njk'));
    }
  }
  candidates.push(path.join(ROOT_DIR, 'dist', 'views', 'errors', 'maintenance.njk'));
  candidates.push(path.join(ROOT_DIR, 'views', 'errors', 'maintenance.njk'));

  for (const filePath of candidates) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile()) {
        if (filePath !== cachedMaintPath || stat.mtimeMs !== cachedMaintMtime) {
          cachedMaintBuf = fs.readFileSync(filePath);
          cachedMaintPath = filePath;
          cachedMaintMtime = stat.mtimeMs;
        }
        return cachedMaintBuf;
      }
    } catch {
      // try next candidate
    }
  }
  return cachedMaintBuf;
}

let activeServer = null;
let inflight = 0;
const listener = http.createServer((req, res) => {
  if (restartInProgress || !activeServer) {
    res.writeHead(503, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store', 'Retry-After':'10'});
    res.end(getMaintenancePageBuffer());
    return;
  }
  inflight++;
  res.once('close', () => { inflight--; });
  activeServer.app.server.emit('request', req, res);
});
let restartInProgress = false;
let shutdownRequested = false;

async function startRelease(attemptRollback = true) {
  const pointer = readPointer();
  let target = null;
  let activeVersion = null;

  if (pointer && isSafeVersionDir(pointer.activeVersion)) {
    target = resolveReleaseEntry(pointer.activeVersion);
    activeVersion = pointer.activeVersion;
    if (!target) {
      logBootstrap('error', 'Active release directory missing', { activeVersion });
    }
  }

  if (!target) {
    target = resolveDefaultEntry();
    activeVersion = pointer?.activeVersion || 'root';
  }

  if (!target) {
    logBootstrap('error', 'No runnable server entry found. Build the project with npm run build.');
    process.exit(1);
  }

  process.env.BH_APP_ROOT = ROOT_DIR;
  process.env.BH_SHARED_ROOT = SHARED_ROOT;
  process.env.BH_RELEASES_ROOT = RELEASES_ROOT;
  process.env.BH_RELEASE_DIR = target.releaseDir;
  process.env.BH_POINTER_FILE = POINTER_FILE;

  logBootstrap('info', 'Starting BasketHunt Enterprise CMS release', {
    version: activeVersion,
    entryFile: target.entryFile,
  });

  try {
    // Bust ESM module cache on reload using query string version token
    const url = `${pathToFileURL(target.entryFile).href}?boot=${Date.now()}`;
    const mod = await import(url);
    if (typeof mod.startServer !== 'function') {
      throw new Error('Release server module does not export startServer()');
    }
    activeServer = await mod.startServer({
      supervised: true,
      appRoot: ROOT_DIR,
      releaseDir: target.releaseDir,
      sharedRoot: SHARED_ROOT,
      releasesRoot: RELEASES_ROOT,
      pointerFile: POINTER_FILE,
      requestReload: () => fs.existsSync(RESTART_MARKER) && triggerReload('in-app'),
    });
    logBootstrap('info', 'Release started and healthy', { version: activeVersion });
  } catch (err) {
    logBootstrap('error', 'Release failed to start', {
      version: activeVersion,
      error: err instanceof Error ? err.message : String(err),
    });

    if (attemptRollback && pointer && isSafeVersionDir(pointer.previousVersion)) {
      // On the first upgrade the previous build is the root installation.
      let rootVersion = null;
      try {
        rootVersion = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version;
      } catch {
        rootVersion = null;
      }
      const prev = resolveReleaseEntry(pointer.previousVersion) ||
        (rootVersion && pointer.previousVersion === rootVersion ? resolveDefaultEntry() : null);
      if (prev) {
        logBootstrap('warn', 'Initiating automatic startup rollback to previous release', {
          from: pointer.activeVersion,
          to: pointer.previousVersion,
        });
        // Restore exact previous release commit metadata from trusted persisted records (UPD-02).
        // IMPORTANT: Never substitute BUILD-INFO.json's source `commitSha` for `productionCommitSha`.
        let prevProdSha = pointer.previousProductionCommitSha || null;
        let prevSrcSha = pointer.previousSourceCommitSha || null;
        if (!prevProdSha || !prevSrcSha) {
          try {
            const registryPath = path.join(SHARED_ROOT, 'update-state', 'releases-registry.json');
            if (fs.existsSync(registryPath)) {
              const reg = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
              const match = Array.isArray(reg?.releases)
                ? reg.releases.find((r) => r && r.releaseId === pointer.previousVersion)
                : null;
              if (match) {
                if (!prevProdSha && match.productionCommitSha) prevProdSha = match.productionCommitSha;
                if (!prevSrcSha && match.sourceCommitSha) prevSrcSha = match.sourceCommitSha;
              }
            }
          } catch {
            // Leave missing fields explicitly unverified
          }
        }
        if (!prevProdSha || !prevSrcSha) {
          try {
            const buildInfoPath = path.join(prev.releaseDir, 'BUILD-INFO.json');
            if (fs.existsSync(buildInfoPath)) {
              const bi = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
              if (!prevProdSha && typeof bi.productionCommitSha === 'string' && bi.productionCommitSha.trim()) {
                prevProdSha = bi.productionCommitSha.trim();
              }
              if (!prevSrcSha && typeof bi.sourceCommitSha === 'string' && bi.sourceCommitSha.trim()) {
                prevSrcSha = bi.sourceCommitSha.trim();
              } else if (!prevSrcSha && typeof bi.commitSha === 'string' && bi.commitSha.trim()) {
                prevSrcSha = bi.commitSha.trim();
              }
            }
          } catch {
            // Non-fatal: leave missing fields explicitly unverified
          }
        }
        const metadataVerified = Boolean(prevProdSha);
        writePointerAtomic({
          activatedAt: new Date().toISOString(),
          activeVersion: pointer.previousVersion,
          previousVersion: pointer.activeVersion,
          rolledBackAt: new Date().toISOString(),
          rollbackReason: `Startup failure in ${pointer.activeVersion}: ${err instanceof Error ? err.message : String(err)}`,
          ...(prevProdSha ? { productionCommitSha: prevProdSha } : {}),
          ...(prevSrcSha ? { sourceCommitSha: prevSrcSha } : {}),
          ...(pointer.productionCommitSha ? { previousProductionCommitSha: pointer.productionCommitSha } : {}),
          ...(pointer.sourceCommitSha ? { previousSourceCommitSha: pointer.sourceCommitSha } : {}),
          metadataUnverified: !metadataVerified,
        });

        // Reconcile pending updater-owned maintenance marker so recovered release can exit maintenance once healthy.
        // Handles both pre-existing markers and queued activations missing a marker (activation.json).
        // Never alters manual maintenance (different jobId).
        try {
          const pendingClearFile = path.join(SHARED_ROOT, 'update-state', 'pending-maintenance-clear.json');
          const activationFile = path.join(SHARED_ROOT, 'update-state', 'activation.json');
          const writeMarkerAtomic = (meta) => {
            const tmpClear = `${pendingClearFile}.tmp-${process.pid}`;
            fs.writeFileSync(tmpClear, JSON.stringify(meta, null, 2), { mode: 0o640 });
            fs.renameSync(tmpClear, pendingClearFile);
          };
          if (fs.existsSync(pendingClearFile)) {
            const pendingMeta = JSON.parse(fs.readFileSync(pendingClearFile, 'utf8'));
            if (pendingMeta && pendingMeta.targetId === pointer.activeVersion) {
              writeMarkerAtomic({
                ...pendingMeta,
                targetId: pointer.previousVersion,
                recoveredFrom: pointer.activeVersion,
                action: 'auto-rollback',
                updatedAt: new Date().toISOString(),
              });
            }
          } else if (fs.existsSync(activationFile)) {
            const plan = JSON.parse(fs.readFileSync(activationFile, 'utf8'));
            if (plan && plan.release === pointer.activeVersion && (plan.status === 'restarting' || plan.status === 'running')) {
              writeMarkerAtomic({
                jobId: plan.id,
                planId: plan.id,
                targetId: pointer.previousVersion,
                recoveredFrom: pointer.activeVersion,
                action: 'auto-rollback',
                updatedAt: new Date().toISOString(),
              });
            }
          }
        } catch {
          // Leave marker intact if unreadable for operator inspection
        }
        await startRelease(false);
        return;
      }
    }

    process.exit(1);
  }
}

async function stopActiveServer() {
  if (!activeServer) return;
  try {
    if (typeof activeServer.close === 'function') {
      await Promise.race([
        activeServer.close(),
        new Promise((_, reject) => {
          const t = setTimeout(() => reject(new Error('Active server close timed out after 10s')), 10000);
          t.unref?.();
        }),
      ]);
    }
  } catch (err) {
    logBootstrap('warn', 'Error closing active server during reload/shutdown', {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    activeServer = null;
  }
}

async function triggerReload(reason) {
  if (restartInProgress || shutdownRequested) return;
  restartInProgress = true;
  logBootstrap('info', 'Reloading CMS application', { reason });
  try {
    const deadline = Date.now() + 15000;
    while (inflight && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    await stopActiveServer();
    if (fs.existsSync(RESTART_MARKER)) {
      fs.unlinkSync(RESTART_MARKER);
    }
    await startRelease(true);
  } finally {
    restartInProgress = false;
  }
}

// Poll for restart marker (portable across filesystems & OpenLiteSpeed hosts)
const pollTimer = setInterval(() => {
  if (shutdownRequested || restartInProgress) return;
  if (fs.existsSync(RESTART_MARKER)) {
    triggerReload('restart-marker').catch((err) => {
      logBootstrap('error', 'Reload failed', { error: err.message });
    });
  }
}, 1000);
pollTimer.unref();

async function gracefulShutdown(signal) {
  if (shutdownRequested) return;
  shutdownRequested = true;
  clearInterval(pollTimer);
  listener.close();
  logBootstrap('info', 'Shutting down gracefully', { signal });
  await stopActiveServer();
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGHUP', () => {
  triggerReload('SIGHUP').catch((err) => {
    logBootstrap('error', 'SIGHUP reload failed', { error: err.message });
  });
});

startRelease(true).then(() => {
  const socket = process.env.SOCKET_PATH?.trim();
  if (socket) {
    try {
      if (fs.existsSync(socket)) fs.unlinkSync(socket);
    } catch (err) {
      logBootstrap('warn', 'Could not remove existing Unix socket before listen', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    listener.listen(socket);
  } else {
    listener.listen(Number(process.env.PORT || 3000), process.env.HOST || '0.0.0.0');
  }
}).catch((err) => {
  logBootstrap('error', 'Unhandled bootstrap failure', { error: err.message });
  process.exit(1);
});
