'use strict';

/**
 * BasketHunt Enterprise CMS - Production Hosting Entry Point (CommonJS)
 *
 * Compatible with Node.js 20/22/24, OpenLiteSpeed / OLSPanel, lsnode/Passenger,
 * and standard `node app.cjs` execution. Never invokes `npm install` or TypeScript
 * compilation at runtime. Delegates verified startup to bootstrap/supervisor.mjs.
 */

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');

const REQUIRED_RUNTIME_PACKAGES = [
  'fastify',
  '@fastify/cookie',
  '@fastify/formbody',
  '@fastify/multipart',
  '@fastify/static',
  '@fastify/compress',
  '@fastify/helmet',
  'nunjucks',
  'mysql2/promise',
  'zod',
  'archiver',
  'yauzl',
  'semver',
  'qrcode',
];

function sanitizeStartupError(input) {
  let out = input instanceof Error ? input.message : String(input || 'Unknown startup error');
  out = out.replace(
    /(password|passwd|secret|token|cookie|authorization|api_key|apikey|private_key)\s*[:=]\s*(['"]?)[^'"\s,;]+(\2)/gi,
    '$1=[REDACTED]'
  );
  out = out.replace(
    /(mysql|mariadb|postgres|postgresql|redis|mongodb):\/\/([^:@/\s]+):([^@/\s]+)@/gi,
    '$1://$2:[REDACTED]@'
  );
  out = out.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]'
  );
  return out;
}

function resolveAppRoot(overrideRoot) {
  const candidate = overrideRoot || process.env.BH_APP_ROOT || __dirname;
  return path.resolve(candidate);
}

function resolveSharedRoot(rootDir) {
  if (process.env.BH_SHARED_ROOT) {
    return path.resolve(process.env.BH_SHARED_ROOT);
  }
  const sharedPath = path.join(rootDir, 'shared');
  if (fs.existsSync(sharedPath)) {
    return sharedPath;
  }
  return path.join(rootDir, 'private');
}

function loadEnvFile(rootDir) {
  const envPath = path.join(rootDir, '.env');
  const loadedKeys = [];
  if (!fs.existsSync(envPath)) {
    return { envPath, exists: false, loadedKeys };
  }
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!/^[A-Z0-9_]+$/.test(key) || Object.prototype.hasOwnProperty.call(process.env, key)) {
        continue;
      }
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
      loadedKeys.push(key);
    }
  } catch (err) {
    logStartup('warn', rootDir, 'Could not parse .env file cleanly', {
      error: sanitizeStartupError(err),
    });
  }
  return { envPath, exists: true, loadedKeys };
}

function prepareRuntimeEnvironment(rootDir) {
  const sharedRoot = resolveSharedRoot(rootDir);
  const releasesRoot = process.env.BH_RELEASES_ROOT
    ? path.resolve(process.env.BH_RELEASES_ROOT)
    : path.join(rootDir, 'releases');

  const requiredDirs = [
    path.join(rootDir, 'log'),
    releasesRoot,
    sharedRoot,
    path.join(sharedRoot, 'config'),
    path.join(sharedRoot, 'storage'),
    path.join(sharedRoot, 'logs'),
    path.join(sharedRoot, 'cache'),
    path.join(sharedRoot, 'tmp'),
    path.join(sharedRoot, 'temporary'),
    path.join(sharedRoot, 'backups'),
    path.join(sharedRoot, 'updates'),
    path.join(sharedRoot, 'migrations'),
    path.join(sharedRoot, 'update-state'),
  ];

  const createdDirs = [];
  const warnings = [];
  for (const dir of requiredDirs) {
    try {
      const existed = fs.existsSync(dir);
      fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
      if (!existed) createdDirs.push(dir);
    } catch (err) {
      warnings.push(`Unable to prepare directory ${path.relative(rootDir, dir) || '.'}: ${sanitizeStartupError(err)}`);
    }
  }

  // Create log/stderr.log only if absent; never truncate existing production logs
  const stderrLogPath = path.join(rootDir, 'log', 'stderr.log');
  try {
    fs.mkdirSync(path.join(rootDir, 'log'), { recursive: true, mode: 0o755 });
    const fd = fs.openSync(stderrLogPath, 'a', 0o644);
    fs.closeSync(fd);
  } catch (err) {
    warnings.push(`Unable to initialize log/stderr.log: ${sanitizeStartupError(err)}`);
  }

  return {
    rootDir,
    sharedRoot,
    releasesRoot,
    stderrLogPath,
    createdDirs,
    warnings,
  };
}

function logStartup(level, rootDir, message, meta = {}) {
  const safeMeta = {};
  for (const [k, v] of Object.entries(meta)) {
    safeMeta[k] = typeof v === 'string' ? sanitizeStartupError(v) : v;
  }
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    scope: 'startup',
    level,
    message: sanitizeStartupError(message),
    ...safeMeta,
  });

  if (level === 'error') {
    console.error(entry);
  } else if (level === 'warn') {
    console.warn(entry);
  } else {
    console.log(entry);
  }

  try {
    const sharedRoot = resolveSharedRoot(rootDir);
    const startupLog = path.join(sharedRoot, 'logs', 'startup.log');
    fs.mkdirSync(path.dirname(startupLog), { recursive: true, mode: 0o750 });
    fs.appendFileSync(startupLog, entry + '\n', { mode: 0o640 });
  } catch {
    // Non-fatal if filesystem is read-only
  }
}

function validateSafeAppConfig(rootDir) {
  const sharedRoot = resolveSharedRoot(rootDir);
  const configFile = path.join(sharedRoot, 'config', 'app.json');
  if (!fs.existsSync(configFile)) {
    return { exists: false, valid: true, configFile };
  }
  try {
    const raw = fs.readFileSync(configFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return {
        exists: true,
        valid: false,
        configFile,
        error: 'Configuration file must contain a valid JSON object.',
      };
    }
    return { exists: true, valid: true, configFile };
  } catch (err) {
    return {
      exists: true,
      valid: false,
      configFile,
      error: `Failed to parse stored configuration: ${sanitizeStartupError(err)}`,
    };
  }
}

function resolveAuthoritativePointerFile(rootDir, sharedRoot) {
  if (process.env.BH_POINTER_FILE && process.env.BH_POINTER_FILE.trim()) {
    return path.resolve(process.env.BH_POINTER_FILE.trim());
  }
  const standardPointer = path.join(rootDir, 'current-release.json');
  const standalonePointer = path.join(sharedRoot, 'update-state', 'active-release.json');
  const hasStd = fs.existsSync(standardPointer);
  const hasAlt = fs.existsSync(standalonePointer);
  if (hasAlt && !hasStd) return standalonePointer;
  if (hasStd && hasAlt) {
    try {
      const stdRaw = JSON.parse(fs.readFileSync(standardPointer, 'utf8'));
      const altRaw = JSON.parse(fs.readFileSync(standalonePointer, 'utf8'));
      const stdTs = Date.parse(stdRaw && stdRaw.activatedAt || '') || 0;
      const altTs = Date.parse(altRaw && altRaw.activatedAt || '') || 0;
      if (altTs > stdTs) return standalonePointer;
    } catch {
      // Fall through to standard pointer
    }
  }
  return standardPointer;
}

function validateCompiledArtifacts(rootDir) {
  const supervisorPath = path.join(rootDir, 'bootstrap', 'supervisor.mjs');
  const missing = [];
  if (!fs.existsSync(supervisorPath)) {
    missing.push('bootstrap/supervisor.mjs');
  }

  const sharedRoot = resolveSharedRoot(rootDir);
  const releasesRoot = process.env.BH_RELEASES_ROOT
    ? path.resolve(process.env.BH_RELEASES_ROOT)
    : path.join(rootDir, 'releases');
  const pointerPath = resolveAuthoritativePointerFile(rootDir, sharedRoot);
  const versionRe = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
  let activeReleaseDir = null;
  if (fs.existsSync(pointerPath)) {
    try {
      const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'));
      const rawKey = pointer && (pointer.activeVersion || pointer.releaseId || pointer.version);
      let candidateDir = null;
      if (typeof rawKey === 'string' && versionRe.test(rawKey)) {
        const resolved = path.resolve(releasesRoot, rawKey);
        if (resolved.startsWith(releasesRoot + path.sep)) candidateDir = resolved;
      } else if (pointer && typeof pointer.releaseDir === 'string' && pointer.releaseDir.trim()) {
        const resolved = path.resolve(pointer.releaseDir.trim());
        if (resolved.startsWith(releasesRoot + path.sep) && versionRe.test(path.basename(resolved))) {
          candidateDir = resolved;
        }
      }
      if (candidateDir && fs.existsSync(path.join(candidateDir, 'dist', 'src', 'server.js'))) {
        activeReleaseDir = candidateDir;
      }
    } catch {
      // Fall back to root dist check
    }
  }

  const rootCompiledServer = path.join(rootDir, 'dist', 'src', 'server.js');
  const compiledServer = activeReleaseDir
    ? path.join(activeReleaseDir, 'dist', 'src', 'server.js')
    : rootCompiledServer;

  const isTsxDevProcess = process.execArgv.some((arg) => /tsx/i.test(arg)) ||
    Boolean(process.env.TSX_PRELOAD);

  if (!fs.existsSync(compiledServer)) {
    const devFallback = path.join(rootDir, 'src', 'server.ts');
    if (!(isTsxDevProcess && fs.existsSync(devFallback))) {
      missing.push('dist/src/server.js');
    }
  }

  const compiledMigrations = path.join(activeReleaseDir || rootDir, 'dist', 'migrations', '0001_initial_schema.js');
  if (!fs.existsSync(compiledMigrations) && !isTsxDevProcess) {
    missing.push('dist/migrations/0001_initial_schema.js');
  }

  return {
    ok: missing.length === 0,
    missing,
    supervisorPath,
    compiledServer,
  };
}

function validateProductionDependencies(rootDir, activeReleaseDir) {
  const relPkgPath = activeReleaseDir ? path.join(activeReleaseDir, 'package.json') : null;
  const rootPkgPath = path.join(rootDir, 'package.json');
  const pkgPath = relPkgPath && fs.existsSync(relPkgPath) ? relPkgPath : rootPkgPath;
  let req;
  try {
    req = createRequire(fs.existsSync(pkgPath) ? pkgPath : path.join(rootDir, 'app.cjs'));
  } catch (err) {
    return {
      ok: false,
      missing: ['package.json/module-resolver'],
      error: sanitizeStartupError(err),
    };
  }

  const missing = [];
  for (const modName of REQUIRED_RUNTIME_PACKAGES) {
    try {
      req.resolve(modName);
    } catch {
      // Fall back to root resolver only if active release doesn't declare its own node_modules
      if (pkgPath !== rootPkgPath && fs.existsSync(rootPkgPath)) {
        try {
          const rootReq = createRequire(rootPkgPath);
          rootReq.resolve(modName);
          continue;
        } catch {
          // Still missing
        }
      }
      missing.push(modName);
    }
  }

  return {
    ok: missing.length === 0,
    missing,
  };
}

function startupPreflight(rootDirInput) {
  const rootDir = resolveAppRoot(rootDirInput);
  loadEnvFile(rootDir);
  const runtime = prepareRuntimeEnvironment(rootDir);

  if (!fs.existsSync(path.join(rootDir, 'package.json'))) {
    return {
      ok: false,
      rootDir,
      runtime,
      error: 'package.json not found in application root. Ensure the deployment archive extracted directly into the application root.',
    };
  }

  const cfgCheck = validateSafeAppConfig(rootDir);
  if (!cfgCheck.valid) {
    return {
      ok: false,
      rootDir,
      runtime,
      error: cfgCheck.error || 'Stored configuration file is unreadable.',
    };
  }

  const compiled = validateCompiledArtifacts(rootDir);
  if (!compiled.ok) {
    return {
      ok: false,
      rootDir,
      runtime,
      compiled,
      error: `Missing compiled application files (${compiled.missing.join(', ')}). Upload the compiled production release package or run npm run build locally before deploying.`,
    };
  }

  const deps = validateProductionDependencies(rootDir, compiled.compiledServer ? path.dirname(path.dirname(path.dirname(compiled.compiledServer))) : undefined);
  if (!deps.ok) {
    return {
      ok: false,
      rootDir,
      runtime,
      compiled,
      deps,
      error: `Missing required production dependencies in node_modules (${deps.missing.join(', ')}). Upload the full compiled production ZIP containing node_modules or install production dependencies with npm ci --omit=dev.`,
    };
  }

  return {
    ok: true,
    rootDir,
    runtime,
    compiled,
    deps,
  };
}

async function bootApplication(rootDirInput) {
  const preflight = startupPreflight(rootDirInput);
  if (preflight.runtime && preflight.runtime.warnings.length > 0) {
    for (const w of preflight.runtime.warnings) {
      logStartup('warn', preflight.rootDir, w);
    }
  }

  if (!preflight.ok) {
    logStartup('error', preflight.rootDir, preflight.error);
    process.exitCode = 1;
    return preflight;
  }

  const pointerFile = resolveAuthoritativePointerFile(preflight.rootDir, preflight.runtime.sharedRoot);
  process.env.BH_APP_ROOT = preflight.rootDir;
  process.env.BH_SHARED_ROOT = preflight.runtime.sharedRoot;
  process.env.BH_RELEASES_ROOT = preflight.runtime.releasesRoot;
  process.env.BH_POINTER_FILE = pointerFile;
  process.env.BH_SUPERVISOR_NO_AUTOSTART = 'true';

  try {
    const sup = await import(pathToFileURL(preflight.compiled.supervisorPath).href);
    if (sup && typeof sup.runSupervisor === 'function') {
      await sup.runSupervisor({
        appRoot: preflight.rootDir,
        sharedRoot: preflight.runtime.sharedRoot,
        releasesRoot: preflight.runtime.releasesRoot,
        pointerFile,
      });
    }
    return preflight;
  } catch (err) {
    logStartup('error', preflight.rootDir, 'Failed to start bootstrap supervisor', {
      error: sanitizeStartupError(err),
    });
    process.exit(1);
  }
}

module.exports = {
  REQUIRED_RUNTIME_PACKAGES,
  sanitizeStartupError,
  resolveAppRoot,
  resolveSharedRoot,
  loadEnvFile,
  prepareRuntimeEnvironment,
  validateSafeAppConfig,
  validateCompiledArtifacts,
  validateProductionDependencies,
  startupPreflight,
  bootApplication,
};

// Auto-boot both under `node app.cjs` AND OpenLiteSpeed / Passenger `require('./app.cjs')`,
// skipping only when explicitly invoked by unit tests (`BH_APP_CJS_NO_AUTOBOOT=true`).
if (process.env.BH_APP_CJS_NO_AUTOBOOT !== 'true') {
  bootApplication(__dirname).catch((err) => {
    logStartup('error', __dirname, 'Unhandled startup failure', {
      error: sanitizeStartupError(err),
    });
    process.exit(1);
  });
}
