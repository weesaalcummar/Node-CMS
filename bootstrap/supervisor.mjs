/**
 * BasketHunt Enterprise CMS - Stable Release Supervisor & Recovery Bootstrap
 *
 * Remains stable outside replaceable release directories and respects all
 * validated environment overrides (BH_APP_ROOT, BH_SHARED_ROOT, BH_RELEASES_ROOT,
 * BH_POINTER_FILE). Supports:
 * 1. Release-managed layout: reads the authoritative pointer (current-release.json
 *    or private/update-state/active-release.json) and loads releases/<ver>/dist/src/server.js
 *    with bounded automatic rollback to previousVersion if startup crashes.
 * 2. Single-directory production layout: loads dist/src/server.js directly.
 *
 * Exports `runSupervisor(options)` for deterministic startup from standalone
 * app.cjs while preserving auto-start compatibility when invoked directly or
 * imported by legacy app.cjs. Guaranteed singleton: at most one supervisor,
 * one HTTP listener, and one restart watcher per process.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SAFE_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
const FALLBACK_MAINT_HTML = Buffer.from(
  "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>System Update · BasketHunt</title></head><body style=\"margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,sans-serif;background:#f8fafc;color:#0f172a;padding:24px;text-align:center\"><div><h1 style=\"font-size:22px;margin:0 0 8px\">We're making BasketHunt better.</h1><p style=\"color:#64748b;margin:0\">We're performing a system update. We'll be back shortly.</p></div></body></html>"
);

function resolveDefaultRootDir() {
  // Never treat releases/<version> as the permanent application root when this
  // supervisor module is loaded from inside a nested release directory.
  const parent1 = path.resolve(__dirname, '..');
  const parent2 = path.resolve(__dirname, '..', '..');
  if (path.basename(parent2) === 'releases') {
    return path.resolve(__dirname, '..', '..', '..');
  }
  return parent1;
}

function isInsideDir(baseDir, candidate) {
  const base = path.resolve(baseDir);
  const target = path.resolve(candidate);
  return target.startsWith(base + path.sep);
}

function isRealDirInside(baseDir, candidate) {
  if (!isInsideDir(baseDir, candidate)) return false;
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) return false;
    const realBase = fs.realpathSync(baseDir);
    const realTarget = fs.realpathSync(candidate);
    return realTarget.startsWith(realBase + path.sep);
  } catch {
    return false;
  }
}

export function isSafeVersionDir(version) {
  return typeof version === 'string' && SAFE_VERSION_RE.test(version);
}

export function normalizePointerObject(raw, releasesRoot) {
  if (!raw || typeof raw !== 'object') return null;
  let activeVersion = null;
  if (typeof raw.activeVersion === 'string' && isSafeVersionDir(raw.activeVersion)) {
    activeVersion = raw.activeVersion;
  } else if (typeof raw.releaseId === 'string' && isSafeVersionDir(raw.releaseId)) {
    activeVersion = raw.releaseId;
  } else if (typeof raw.version === 'string' && isSafeVersionDir(raw.version)) {
    activeVersion = raw.version;
  } else if (typeof raw.releaseDir === 'string' && raw.releaseDir.trim()) {
    const base = path.basename(raw.releaseDir.trim());
    if (isSafeVersionDir(base) && (!releasesRoot || isInsideDir(releasesRoot, raw.releaseDir.trim()))) {
      activeVersion = base;
    }
  }
  if (!activeVersion) return null;

  const prevRaw = raw.previousVersion ?? raw.previousReleaseId ?? null;
  const previousVersion = typeof prevRaw === 'string' && isSafeVersionDir(prevRaw) ? prevRaw : null;

  return {
    ...raw,
    activeVersion,
    previousVersion,
    activatedAt: typeof raw.activatedAt === 'string' ? raw.activatedAt : undefined,
  };
}

export function resolveAuthoritativePointerFile(appRoot, sharedRoot, overridePointer) {
  if (overridePointer && String(overridePointer).trim()) {
    return path.resolve(String(overridePointer).trim());
  }
  if (process.env.BH_POINTER_FILE && process.env.BH_POINTER_FILE.trim()) {
    return path.resolve(process.env.BH_POINTER_FILE.trim());
  }
  const standardPath = path.join(appRoot, 'current-release.json');
  const standalonePath = path.join(sharedRoot, 'update-state', 'active-release.json');
  const hasStd = fs.existsSync(standardPath);
  const hasStandalone = fs.existsSync(standalonePath);

  if (hasStd && !hasStandalone) return standardPath;
  if (hasStandalone && !hasStd) return standalonePath;
  if (hasStd && hasStandalone) {
    // Reconcile safely using validated timestamps only; prefer standard path on tie.
    try {
      const stdPtr = JSON.parse(fs.readFileSync(standardPath, 'utf8'));
      const altPtr = JSON.parse(fs.readFileSync(standalonePath, 'utf8'));
      const stdTs = Date.parse(stdPtr?.activatedAt || '') || 0;
      const altTs = Date.parse(altPtr?.activatedAt || '') || 0;
      if (altTs > stdTs) return standalonePath;
    } catch {
      // Fall through to standardPath if one is unreadable
    }
    return standardPath;
  }
  return standardPath;
}

function sanitizeBootstrapText(input) {
  let out = String(input || '');
  out = out.replace(/(password|passwd|secret|token|cookie|authorization)\s*[:=]\s*(['"]?)[^'"\s,;]+(\2)/gi, '$1=[REDACTED]');
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  return out;
}

// Module-level singleton state — guarantees at most one supervisor per process.
let supervisorStarted = false;
let supervisorPromise = null;

export async function runSupervisor(options = {}) {
  if (supervisorStarted && supervisorPromise) {
    return supervisorPromise;
  }
  supervisorStarted = true;
  supervisorPromise = startSupervisorInternal(options);
  return supervisorPromise;
}

async function startSupervisorInternal(options = {}) {
  const ROOT_DIR = path.resolve(
    options.appRoot || process.env.BH_APP_ROOT || resolveDefaultRootDir()
  );
  const SHARED_ROOT = path.resolve(
    options.sharedRoot ||
      process.env.BH_SHARED_ROOT ||
      (fs.existsSync(path.join(ROOT_DIR, 'shared'))
        ? path.join(ROOT_DIR, 'shared')
        : path.join(ROOT_DIR, 'private'))
  );
  const RELEASES_ROOT = path.resolve(
    options.releasesRoot || process.env.BH_RELEASES_ROOT || path.join(ROOT_DIR, 'releases')
  );
  const POINTER_FILE = resolveAuthoritativePointerFile(ROOT_DIR, SHARED_ROOT, options.pointerFile);
  const RESTART_MARKER = path.join(SHARED_ROOT, 'update-state', 'restart.request');
  const BOOT_LOG_FILE = path.join(SHARED_ROOT, 'logs', 'bootstrap.log');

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
      const normalized = normalizePointerObject(raw, RELEASES_ROOT);
      if (!normalized) {
        logBootstrap('error', 'Release pointer does not contain a valid version identifier', {
          pointerFile: path.basename(POINTER_FILE),
        });
        return null;
      }
      return normalized;
    } catch (err) {
      logBootstrap('error', 'Failed to parse release pointer', {
        pointerFile: path.basename(POINTER_FILE),
        error: err.message,
      });
      return null;
    }
  }

  function writePointerAtomic(data) {
    fs.mkdirSync(path.dirname(POINTER_FILE), { recursive: true, mode: 0o750 });
    const tmp = `${POINTER_FILE}.${process.pid}.${Date.now()}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o640);
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, POINTER_FILE);
  }

  function resolveReleaseEntry(version) {
    if (!isSafeVersionDir(version)) return null;
    const releaseDir = path.resolve(RELEASES_ROOT, version);
    if (!isRealDirInside(RELEASES_ROOT, releaseDir)) return null;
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
  let cachedMaintBuf = FALLBACK_MAINT_HTML;

  function getMaintenancePageBuffer() {
    const candidates = [];
    const pointer = readPointer();
    if (pointer && isSafeVersionDir(pointer.activeVersion)) {
      const releaseDir = path.resolve(RELEASES_ROOT, pointer.activeVersion);
      if (isRealDirInside(RELEASES_ROOT, releaseDir)) {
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
  let restartInProgress = false;
  let shutdownRequested = false;
  const failedStartupVersions = new Set();

  const listener = http.createServer((req, res) => {
    if (restartInProgress || !activeServer) {
      res.writeHead(503, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': '10',
      });
      res.end(getMaintenancePageBuffer());
      return;
    }
    inflight++;
    res.once('close', () => { inflight--; });
    activeServer.app.server.emit('request', req, res);
  });

  function reconcilePendingRollbackMarker(failedVersion, recoveredVersion) {
    // Reconcile pending updater-owned maintenance marker so recovered release can exit maintenance once healthy.
    // Never alters manual maintenance (different jobId).
    try {
      const pendingClearFile = path.join(SHARED_ROOT, 'update-state', 'pending-maintenance-clear.json');
      const activationFile = path.join(SHARED_ROOT, 'update-state', 'activation.json');
      const writeMarkerAtomic = (meta) => {
        const tmpClear = `${pendingClearFile}.tmp-${process.pid}`;
        fs.writeFileSync(tmpClear, JSON.stringify(meta, null, 2) + '\n', { mode: 0o640 });
        fs.renameSync(tmpClear, pendingClearFile);
      };
      if (fs.existsSync(pendingClearFile)) {
        const pendingMeta = JSON.parse(fs.readFileSync(pendingClearFile, 'utf8'));
        if (pendingMeta && pendingMeta.targetId === failedVersion) {
          writeMarkerAtomic({
            ...pendingMeta,
            targetId: recoveredVersion,
            recoveredFrom: failedVersion,
            action: 'auto-rollback',
            updatedAt: new Date().toISOString(),
          });
        }
      } else if (fs.existsSync(activationFile)) {
        const plan = JSON.parse(fs.readFileSync(activationFile, 'utf8'));
        if (plan && plan.release === failedVersion && (plan.status === 'restarting' || plan.status === 'running')) {
          writeMarkerAtomic({
            jobId: plan.id,
            planId: plan.id,
            targetId: recoveredVersion,
            recoveredFrom: failedVersion,
            action: 'auto-rollback',
            updatedAt: new Date().toISOString(),
          });
        }
      }
    } catch {
      // Leave marker intact if unreadable for operator inspection
    }
  }

  function resolvePreviousReleaseMetadata(prevReleaseDir, previousVersion, pointer) {
    let prevProdSha = pointer.previousProductionCommitSha || null;
    let prevSrcSha = pointer.previousSourceCommitSha || null;
    if (!prevProdSha || !prevSrcSha) {
      try {
        const registryPath = path.join(SHARED_ROOT, 'update-state', 'releases-registry.json');
        if (fs.existsSync(registryPath)) {
          const reg = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
          const match = Array.isArray(reg?.releases)
            ? reg.releases.find((r) => r && r.releaseId === previousVersion)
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
        const buildInfoPath = path.join(prevReleaseDir, 'BUILD-INFO.json');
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
        // Non-fatal
      }
    }
    return { prevProdSha, prevSrcSha };
  }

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
      pointerFile: POINTER_FILE,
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
      failedStartupVersions.delete(activeVersion);
      logBootstrap('info', 'Release started and healthy', { version: activeVersion });
    } catch (err) {
      failedStartupVersions.add(activeVersion);
      logBootstrap('error', 'Release failed to start', {
        version: activeVersion,
        error: err instanceof Error ? err.message : String(err),
      });

      if (
        attemptRollback &&
        pointer &&
        isSafeVersionDir(pointer.previousVersion) &&
        !failedStartupVersions.has(pointer.previousVersion)
      ) {
        let rootVersion = null;
        try {
          rootVersion = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version;
        } catch {
          rootVersion = null;
        }
        const prev =
          resolveReleaseEntry(pointer.previousVersion) ||
          (rootVersion && pointer.previousVersion === rootVersion ? resolveDefaultEntry() : null);
        if (prev) {
          logBootstrap('warn', 'Initiating automatic startup rollback to previous release', {
            from: pointer.activeVersion,
            to: pointer.previousVersion,
          });
          const { prevProdSha, prevSrcSha } = resolvePreviousReleaseMetadata(
            prev.releaseDir,
            pointer.previousVersion,
            pointer
          );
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
            metadataUnverified: !prevProdSha,
          });
          reconcilePendingRollbackMarker(pointer.activeVersion, pointer.previousVersion);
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
      while (inflight > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await stopActiveServer();
      try {
        if (fs.existsSync(RESTART_MARKER)) {
          fs.unlinkSync(RESTART_MARKER);
        }
      } catch {
        // Non-fatal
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

  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGHUP', () => {
    triggerReload('SIGHUP').catch((err) => {
      logBootstrap('error', 'SIGHUP reload failed', { error: err.message });
    });
  });

  await startRelease(true);

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    listener.once('error', onError);
    const socket = process.env.SOCKET_PATH?.trim();
    if (socket) {
      try {
        if (fs.existsSync(socket)) fs.unlinkSync(socket);
      } catch (err) {
        logBootstrap('warn', 'Could not remove existing Unix socket before listen', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      listener.listen(socket, () => {
        listener.off('error', onError);
        resolve();
      });
    } else {
      listener.listen(Number(process.env.PORT || 3000), process.env.HOST || '0.0.0.0', () => {
        listener.off('error', onError);
        resolve();
      });
    }
  });

  return {
    appRoot: ROOT_DIR,
    sharedRoot: SHARED_ROOT,
    releasesRoot: RELEASES_ROOT,
    pointerFile: POINTER_FILE,
    restartMarker: RESTART_MARKER,
    listener,
    triggerReload,
    shutdown: gracefulShutdown,
  };
}

// Auto-start when run directly (`node bootstrap/supervisor.mjs`) OR imported by legacy app.cjs
// that does not set BH_SUPERVISOR_NO_AUTOSTART=true.
if (process.env.BH_SUPERVISOR_NO_AUTOSTART !== 'true') {
  runSupervisor().catch((err) => {
    console.error(JSON.stringify({
      ts: new Date().toISOString(),
      scope: 'bootstrap',
      level: 'error',
      message: 'Unhandled bootstrap failure',
      error: err instanceof Error ? err.message : String(err),
    }));
    process.exit(1);
  });
}
