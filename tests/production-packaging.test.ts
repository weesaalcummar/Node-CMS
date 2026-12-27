import { CMS_VERSION } from '../src/core/constants.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { createCmsApp } from '../src/core/app-factory.js';
import { createAppPaths, ensurePrivateDirectories } from '../src/core/paths.js';
import { ConfigStore } from '../src/config/config-store.js';
import { InstallerDiagnosticError, InstallerService } from '../src/installer/installer-service.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';

const require = createRequire(import.meta.url);

function loadAppCjsHelpers() {
  process.env.BH_APP_CJS_NO_AUTOBOOT = 'true';
  try {
    return require(path.join(process.cwd(), 'app.cjs')) as {
      REQUIRED_RUNTIME_PACKAGES: string[];
      sanitizeStartupError: (s: unknown) => string;
      prepareRuntimeEnvironment: (root: string) => {
        rootDir: string;
        sharedRoot: string;
        releasesRoot: string;
        stderrLogPath: string;
        createdDirs: string[];
        warnings: string[];
      };
      validateCompiledArtifacts: (root: string) => { ok: boolean; missing: string[] };
      validateProductionDependencies: (root: string) => { ok: boolean; missing: string[] };
      startupPreflight: (root: string) => { ok: boolean; error?: string };
    };
  } finally {
    delete process.env.BH_APP_CJS_NO_AUTOBOOT;
  }
}

async function extractZipWithYauzl(zipPath: string, destDir: string): Promise<string[]> {
  const extractedEntries: string[] = [];
  await new Promise<void>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err || new Error('Unable to open ZIP'));
      zip.on('error', reject);
      zip.on('entry', (entry) => {
        extractedEntries.push(entry.fileName);
        const target = path.resolve(destDir, entry.fileName);
        if (target !== destDir && !target.startsWith(destDir + path.sep)) {
          return reject(new Error(`Unsafe ZIP path: ${entry.fileName}`));
        }
        if (entry.fileName.endsWith('/')) {
          fs.mkdirSync(target, { recursive: true, mode: 0o750 });
          zip.readEntry();
          return;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o750 });
        zip.openReadStream(entry, (sErr, stream) => {
          if (sErr || !stream) return reject(sErr || new Error('ZIP read error'));
          const ws = fs.createWriteStream(target, { mode: 0o644 });
          stream.on('error', reject);
          ws.on('error', reject);
          ws.on('finish', () => zip.readEntry());
          stream.pipe(ws);
        });
      });
      zip.on('end', () => resolve());
      zip.readEntry();
    });
  });
  return extractedEntries;
}

test('package.json and package-lock.json resolve Vite/esbuild and runtime dependencies without conflicts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
    version: string;
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const lockPath = path.join(process.cwd(), 'package-lock.json');
  assert.equal(fs.existsSync(lockPath), true);
  assert.ok(pkg.scripts['release:build']);
  assert.match(String(pkg.devDependencies['esbuild']), /\^0\.28\./);
  assert.ok(pkg.devDependencies['typescript']);
  assert.ok(pkg.devDependencies['tsx']);
  // Ensure dev/bundler tools do not bloat production dependencies
  assert.equal(pkg.dependencies['vite'], undefined);
  assert.equal(pkg.dependencies['esbuild'], undefined);

  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
    packages: Record<string, { version?: string; peerOptional?: Record<string, string> }>;
  };
  const rootEsbuild = lock.packages['node_modules/esbuild']?.version;
  assert.ok(rootEsbuild && rootEsbuild.startsWith('0.28.'), `Expected esbuild 0.28.x in lockfile, got ${rootEsbuild}`);
});

test('Runtime directory preparation creates missing log/stderr.log & private dirs without truncating existing logs', () => {
  const appCjs = loadAppCjsHelpers();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-runtime-dirs-'));

  try {
    const res1 = appCjs.prepareRuntimeEnvironment(tmpDir);
    assert.equal(fs.existsSync(path.join(tmpDir, 'log')), true);
    assert.equal(fs.existsSync(res1.stderrLogPath), true);
    assert.equal(fs.statSync(res1.stderrLogPath).size, 0);

    for (const sub of ['config', 'storage', 'logs', 'cache', 'tmp', 'backups', 'updates', 'temporary', 'migrations', 'update-state']) {
      assert.equal(fs.existsSync(path.join(tmpDir, 'private', sub)), true, `Missing private/${sub}`);
    }

    // Write existing production log line and confirm second run never truncates it
    const sentinelLog = '2026-12-26T00:00:00Z existing production stderr line\n';
    fs.writeFileSync(res1.stderrLogPath, sentinelLog);
    appCjs.prepareRuntimeEnvironment(tmpDir);
    assert.equal(fs.readFileSync(res1.stderrLogPath, 'utf8'), sentinelLog);

    // Verify TypeScript ensurePrivateDirectories also covers cache, tmp, log, stderr.log
    const paths = createAppPaths({
      appRoot: tmpDir,
      sharedRoot: path.join(tmpDir, 'shared-custom'),
      releasesRoot: path.join(tmpDir, 'releases'),
      pointerFile: path.join(tmpDir, 'current-release.json'),
    });
    ensurePrivateDirectories(paths);
    assert.equal(fs.existsSync(paths.cacheDir), true);
    assert.equal(fs.existsSync(paths.tmpDir), true);
    assert.equal(fs.existsSync(paths.stderrLogFile), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('app.cjs preflight detects missing compiled files, missing production dependencies, and redacts secrets', () => {
  const appCjs = loadAppCjsHelpers();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-preflight-fail-'));

  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'test', version: '1.0.0' }));
    fs.mkdirSync(path.join(tmpDir, 'bootstrap'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'bootstrap', 'supervisor.mjs'), '');

    // Missing compiled dist/src/server.js
    const missingCompiled = appCjs.startupPreflight(tmpDir);
    assert.equal(missingCompiled.ok, false);
    assert.match(String(missingCompiled.error), /dist\/src\/server\.js/);

    // Add compiled placeholders, but leave node_modules missing
    fs.mkdirSync(path.join(tmpDir, 'dist', 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'dist', 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'dist', 'src', 'server.js'), 'export async function startServer() {}');
    fs.writeFileSync(path.join(tmpDir, 'dist', 'migrations', '0001_initial_schema.js'), '');

    const missingDeps = appCjs.validateProductionDependencies(tmpDir);
    assert.equal(missingDeps.ok, false);
    assert.ok(missingDeps.missing.includes('fastify'));

    // Secret sanitization in startup errors
    const sanitized = appCjs.sanitizeStartupError(
      'Failed mysql://admin:SuperSecretDb123@127.0.0.1/cms with password=TopSecret99!'
    );
    assert.ok(!sanitized.includes('SuperSecretDb123'));
    assert.ok(!sanitized.includes('TopSecret99!'));
    assert.match(sanitized, /\[REDACTED\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Generated production ZIP extracts cleanly, passes app.cjs startup, and boots HTTP /livez on Node.js', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
  const prodDir = path.join(process.cwd(), 'artifacts', 'production');
  const zipPath = path.join(prodDir, `BasketHunt-CMS-v${pkg.version}-linux-x64.zip`);
  const shaPath = path.join(prodDir, `BasketHunt-CMS-v${pkg.version}-linux-x64.zip.sha256`);
  const manifestPath = path.join(prodDir, 'release-manifest.json');
  const guidePath = path.join(prodDir, 'INSTALLATION.md');

  assert.equal(fs.existsSync(zipPath), true, `Expected production ZIP at ${zipPath}`);
  assert.equal(fs.existsSync(shaPath), true);
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(fs.existsSync(guidePath), true);

  // Verify GitHub-friendly ZIP size (< 50 MB)
  const zipSize = fs.statSync(zipPath).size;
  assert.ok(zipSize > 100_000 && zipSize < 50 * 1024 * 1024, `Unexpected ZIP size: ${zipSize}`);

  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-zip-extract-'));
  try {
    const entries = await extractZipWithYauzl(zipPath, extractDir);

    // Must extract directly into root (no single wrapper folder) and exclude secrets/DBs/nested ZIPs
    assert.ok(entries.includes('app.cjs'));
    assert.ok(entries.includes('BUILD-INFO.json'));
    const buildInfo = JSON.parse(fs.readFileSync(path.join(extractDir, 'BUILD-INFO.json'), 'utf8')) as {
      version?: string;
      commitSha?: string;
    };
    assert.equal(buildInfo.version, pkg.version);
    assert.ok(typeof buildInfo.commitSha === 'string' && buildInfo.commitSha.length > 0);
    assert.ok(entries.includes('package.json'));
    assert.ok(entries.includes('package-lock.json'));
    assert.ok(entries.includes('dist/src/server.js'));
    assert.ok(entries.includes('log/stderr.log'));
    assert.equal(entries.some((e) => /\.zip$/i.test(e)), false);
    assert.equal(entries.some((e) => /^artifacts\//i.test(e)), false);
    assert.equal(entries.some((e) => /\.sqlite/i.test(e)), false);
    assert.equal(entries.some((e) => /^private\/config\/app\.json$/i.test(e)), false);
    assert.equal(entries.some((e) => /\.(exe|dll|dylib|pem|key)$/i.test(e)), false);

    // Verify extracted runtime directories & empty log/stderr.log
    assert.equal(fs.existsSync(path.join(extractDir, 'log', 'stderr.log')), true);
    assert.equal(fs.statSync(path.join(extractDir, 'log', 'stderr.log')).size, 0);
    for (const d of ['logs', 'storage', 'cache', 'tmp', 'config', 'backups', 'updates', 'update-state']) {
      assert.equal(fs.existsSync(path.join(extractDir, 'private', d)), true, `Extracted missing private/${d}`);
    }

    // Boot extracted app.cjs directly as a real production child process
    const testPort = 39000 + Math.floor(Math.random() * 5000);
    const child = spawn(process.execPath, ['app.cjs'], {
      cwd: extractDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(testPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      let ready = false;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${testPort}/livez`);
          if (r.status === 200) {
            const data = (await r.json()) as { status: string; live: boolean };
            assert.equal(data.status, 'alive');
            assert.equal(data.live, true);
            ready = true;
            break;
          }
        } catch {
          await new Promise((r) => setTimeout(r, 150));
        }
      }
      assert.equal(ready, true, 'Extracted production app.cjs did not start and answer /livez within 10s');

      // /readyz should cleanly report 503 not_installed before setup wizard runs
      const readyz = await fetch(`http://127.0.0.1:${testPort}/readyz`);
      assert.equal(readyz.status, 503);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
      });
    }
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
});

test('Existing completed installation refuses silent overwrite (409), authorizes re-link safely preserving data, and persists across restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-preserve-install-'));
  const sharedRoot = path.join(tmpDir, 'shared');
  const releasesRoot = path.join(tmpDir, 'releases');
  const pointerFile = path.join(tmpDir, 'current-release.json');
  const paths = createAppPaths({
    appRoot: process.cwd(),
    sharedRoot,
    releasesRoot,
    pointerFile,
  });

  try {
    // 1. Complete initial install
    const configStore1 = new ConfigStore(paths);
    const installer1 = new InstallerService(paths, configStore1, async () => {});
    await installer1.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: {
        siteName: 'Original Production Site',
        siteUrl: 'https://cms.example.com',
        timezone: 'UTC',
        language: 'en',
      },
      admin: {
        fullName: 'Primary Owner',
        email: 'owner@example.com',
        password: 'OwnerPassword123',
        confirmPassword: 'OwnerPassword123',
      },
    });

    // Seed custom tenant record in SQLite to simulate existing customer data
    const dbSeed = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: paths.sqliteDbFile });
    const now = new Date().toISOString();
    await dbSeed.query(
      `INSERT INTO "${dbSeed.table('tenants')}" (tenant_id, name, slug, status, is_primary, contact_email, notes, created_at, updated_at)
       VALUES ('tn_customer_keep', 'Customer Keep Corp', 'customer-keep', 'active', 0, 'keep@customer.com', 'Must survive re-link & restart', ?, ?)`,
      [now, now]
    );
    await dbSeed.close();

    // 2. Simulate config/app.json loss while database still has completed install
    fs.rmSync(paths.configFile, { force: true });
    const configStore2 = new ConfigStore(paths);
    const installer2 = new InstallerService(paths, configStore2, async () => {});

    // Without allowExistingOverwrite: must fail with 409 CONFLICT
    await assert.rejects(
      async () => {
        await installer2.executeInstall({
          db: { driver: 'sqlite', prefix: 'bh_' },
          site: {
            siteName: 'Re-linked Production Site',
            siteUrl: 'https://cms.example.com',
            timezone: 'UTC',
            language: 'en',
          },
          admin: {
            fullName: 'Primary Owner',
            email: 'owner@example.com',
            password: 'OwnerPassword123',
            confirmPassword: 'OwnerPassword123',
          },
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof InstallerDiagnosticError);
        assert.equal(err.statusCode, 409);
        assert.equal(err.diagnostic.dbErrorCode, 'CONFLICT');
        return true;
      }
    );

    // With allowExistingOverwrite: true -> re-links cleanly without wiping customer tenants
    const relinkRes = await installer2.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_', allowExistingOverwrite: true },
      site: {
        siteName: 'Re-linked Production Site',
        siteUrl: 'https://cms.example.com',
        timezone: 'UTC',
        language: 'en',
      },
      admin: {
        fullName: 'Primary Owner',
        email: 'owner@example.com',
        password: 'OwnerPassword123',
        confirmPassword: 'OwnerPassword123',
      },
    });
    assert.equal(relinkRes.version, CMS_VERSION);
    assert.equal(configStore2.isInstalled(), true);

    // 3. Reboot createCmsApp and verify customer tenant and installed state persist across restarts
    const { app, ctx } = await createCmsApp({
      appRoot: process.cwd(),
      sharedRoot,
      releasesRoot,
      pointerFile,
      consoleLogging: false,
      skipAutoReload: true,
    });
    try {
      assert.equal(ctx.configStore.isInstalled(), true);
      const db = ctx.dbManager.get();
      const kept = await db.query<{ name: string }>(
        `SELECT name FROM "${db.table('tenants')}" WHERE tenant_id = 'tn_customer_keep'`
      );
      assert.equal(kept.rows.length, 1);
      assert.equal(kept.rows[0]?.name, 'Customer Keep Corp');
    } finally {
      await app.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
