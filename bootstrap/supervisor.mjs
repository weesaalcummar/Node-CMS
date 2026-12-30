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
  '<!doctype html><html><head><meta charset="utf-8"><title>System Update · BasketHunt</title></head><body><h1>We\'re making BasketHunt better.</h1><p>We\'re performing a system update. We\'ll be back shortly.</p></body></html>'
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
