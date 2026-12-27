/**
 * BasketHunt Enterprise CMS - Production Release Builder (npm run release:build)
 *
 * Builds and validates a self-contained, precompiled Linux x64 production package:
 *   artifacts/production/BasketHunt-CMS-v<version>-linux-x64.zip
 *   artifacts/production/BasketHunt-CMS-v<version>-linux-x64.zip.sha256
 *   artifacts/production/release-manifest.json
 *   artifacts/production/INSTALLATION.md
 *
 * Includes compiled JS (dist/), migrations, views, public assets, bootstrap,
 * app.cjs, package.json, package-lock.json, production-only node_modules/,
 * empty runtime directories (private/*, log/), and empty log/stderr.log.
 *
 * Strictly excludes: artifacts/, .env, private/config/app.json, SQLite DBs,
 * uploaded customer data, private signing keys, tests/, tools/, and Windows/macOS binaries.
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZipArchive } from 'archiver';
import yauzl from 'yauzl';

const ROOT = process.cwd();
const PROD_ARTIFACTS_DIR = path.join(ROOT, 'artifacts', 'production');

const REQUIRED_EMPTY_DIRS = [
  'log/',
  'releases/',
  'private/',
  'private/config/',
  'private/logs/',
  'private/storage/',
  'private/cache/',
  'private/tmp/',
  'private/temporary/',
  'private/backups/',
  'private/updates/',
  'private/migrations/',
  'private/update-state/',
];

const FORBIDDEN_ZIP_PATTERNS = [
  /^artifacts\//i,
  /\.zip$/i,
  /^\.env($|\.)/i,
  /^\.git\//i,
  /^private\/config\/app\.json$/i,
  /^private\/config\/trusted-update-keys\.json$/i,
  /^private\/config\/github-update-auth\.json$/i,
  /\.sqlite($|-wal|-shm)/i,
  /\.(pem|key|p12|pfx)$/i,
  /^tools\//i,
  /^tests\//i,
  /public\/assets\/aistudio\//i,
];

function runStep(cmd: string, args: string[], cwd = ROOT): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function collectFiles(
  baseDir: string,
  zipPrefix: string,
  ignorePrefixes: string[] = []
): Array<{ zipPath: string; diskPath: string; mode: number }> {
  const entries: Array<{ zipPath: string; diskPath: string; mode: number }> = [];
  if (!fs.existsSync(baseDir)) return entries;

  const walk = (dir: string, relDir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const diskPath = path.join(dir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      const zipPath = zipPrefix ? `${zipPrefix}/${relPath}` : relPath;

      if (ignorePrefixes.some((ig) => zipPath === ig || zipPath.startsWith(ig + '/'))) {
        continue;
      }

      if (entry.isDirectory()) {
        walk(diskPath, relPath);
      } else if (entry.isFile()) {
        const st = fs.statSync(diskPath);
        entries.push({ zipPath, diskPath, mode: st.mode & 0o777 });
      }
    }
  };

  walk(baseDir, '');
  return entries;
}

function pruneNonLinuxPrebuilds(nodeModulesDir: string): number {
  let removed = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (/^(win32|darwin|android|ios)-/i.test(entry.name)) {
          fs.rmSync(full, { recursive: true, force: true });
          removed += 1;
          continue;
        }
        walk(full);
      } else if (entry.isFile() && /\.(exe|dll|dylib|pdb)$/i.test(entry.name)) {
        fs.rmSync(full, { force: true });
        removed += 1;
      } else if (entry.isFile() && /\.zip$/i.test(entry.name) && /\/(test|tests|__tests__|fixtures)\//i.test(full.replace(/\\/g, '/'))) {
        fs.rmSync(full, { force: true });
        removed += 1;
      }
    }
  };
  if (fs.existsSync(nodeModulesDir)) walk(nodeModulesDir);
  return removed;
}

function detectNonLinuxBinaries(nodeModulesDir: string): string[] {
  const bad: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (/^(win32|darwin)(-|\/|$)/i.test(entry.name) || /-(win32|darwin)-/i.test(entry.name)) {
          bad.push(nextRel);
          continue;
        }
        walk(full, nextRel);
      } else if (entry.isFile()) {
        if (/\.(exe|dll|dylib|pdb)$/i.test(entry.name)) {
          bad.push(nextRel);
        }
      }
    }
  };
  if (fs.existsSync(nodeModulesDir)) walk(nodeModulesDir, '');
  return bad;
}

function buildInstallationGuide(version: string, zipFileName: string): string {
  return `# BasketHunt Enterprise CMS v${version} — Production Deployment Guide (OLSPanel / OpenLiteSpeed / Linux x64)

## Package Contents
- Archive: \`${zipFileName}\`
- Startup File: \`app.cjs\`
- Runtime: Node.js 20 / 22 / 24 (Linux x64)
- Database: MariaDB 10.6+ or MySQL 8.0+

This archive is **precompiled** and includes **production-only \`node_modules/\`**, compiled \`dist/\` server & migrations, templates (\`views/\`), static assets (\`public/\`), and required empty runtime directories (\`log/stderr.log\`, \`private/*\`). No server-side \`npm install\` or TypeScript compilation is required.

---

## Fresh Installation (OLSPanel / OpenLiteSpeed)
1. Upload \`${zipFileName}\` into your website's Node.js application root directory.
2. Extract the archive directly into the application root (verify \`app.cjs\`, \`package.json\`, \`dist/\`, \`node_modules/\`, and \`log/stderr.log\` sit at the root — no extra nested folder).
3. In OLSPanel Node.js Application settings:
   - **Node.js Version**: \`24\` (or \`20+\` / \`22+\`)
   - **Startup File**: \`app.cjs\`
   - **Application Mode**: \`production\`
4. Verify folder write access for the Node.js app user (mode \`750\`, never \`777\`) on \`log/\`, \`private/\`, and \`releases/\`.
5. Start / Restart the application in OLSPanel.
6. Visit your domain to open \`/install\` and complete the MariaDB/MySQL setup wizard.

---

## Automatic downloads and scheduled updates

For a fresh installation using the included systemd units, create shared/logs
before the first launch. Give the baskethunt user ownership of the application
and use /var/www/baskethunt-cms or adjust paths and user in both units.
For an existing private/ installation, keep its storage location. Set
BH_SHARED_ROOT explicitly for both processes before creating shared/logs.

Configure BH_DEPLOY_KEY_PATH in .env with a dedicated read-only GitHub deploy key.
Use Node.js 24, npm and git on the system path. Run the CMS as one app.cjs process.
Test with ./scripts/bhcms download. Copy the two deploy/systemd/baskethunt-updater.*
units to /etc/systemd/system, run systemctl daemon-reload, then
systemctl enable --now baskethunt-updater.timer. The timer stages builds every
five minutes. In /updates, a Super Admin can choose Update now or Schedule for
later, enter local time and confirm with their password. A pending schedule
can be cancelled or brought forward. An overdue schedule runs on next startup.
Verify the running commit after restart, even if the version number is unchanged.

## Protecting Existing Installations During Upgrades
- **Never overwrite** an existing live site's \`private/\` (or \`shared/\`) folder or database tables with a fresh archive.
- For upgrading an already-installed site, use the **Update Center** (\`/updates\`) with a signed Update Package generated via \`npm run update:build\`.
- Signed update packages deploy strictly into \`releases/<version>/\` and preserve:
  - \`private/config/app.json\` (database credentials, session secret, installation lock)
  - Existing database records, tenants, administrator accounts, RBAC policies, plugins, and branding
  - Uploaded media, email/OAuth/SAML settings, backups, and \`log/stderr.log\`
`;
}

async function inspectZipArchive(zipPath: string): Promise<{
  entryCount: number;
  entries: string[];
  hasLogStderr: boolean;
  emptyDirsPresent: string[];
  forbiddenHits: string[];
}> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err || new Error('Failed to open generated ZIP'));
      const entries: string[] = [];
      const forbiddenHits: string[] = [];
      zip.on('error', reject);
      zip.on('entry', (entry) => {
        entries.push(entry.fileName);
        if (
          entry.fileName !== '.env.example' &&
          FORBIDDEN_ZIP_PATTERNS.some((re) => re.test(entry.fileName))
        ) {
          forbiddenHits.push(entry.fileName);
        }
        zip.readEntry();
      });
      zip.on('end', () => {
        const entrySet = new Set(entries);
        const emptyDirsPresent = REQUIRED_EMPTY_DIRS.filter((d) => entrySet.has(d));
        resolve({
          entryCount: entries.length,
          entries,
          hasLogStderr: entrySet.has('log/stderr.log'),
          emptyDirsPresent,
          forbiddenHits,
        });
      });
      zip.readEntry();
    });
  });
}

export async function runReleaseBuild(): Promise<{
  version: string;
  zipPath: string;
  sha256Path: string;
  manifestPath: string;
  guidePath: string;
  sizeBytes: number;
  sha256: string;
  entryCount: number;
}> {
  const pkgPath = path.join(ROOT, 'package.json');
  const lockPath = path.join(ROOT, 'package-lock.json');
  if (!fs.existsSync(pkgPath) || !fs.existsSync(lockPath)) {
    throw new Error('package.json and package-lock.json are required before running release:build.');
  }

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
    name: string;
    version: string;
    dependencies?: Record<string, string>;
  };
  const version = String(pkg.version || '1.0.0').trim();
  const zipFileName = `BasketHunt-CMS-v${version}-linux-x64.zip`;

  console.log(`[release:build] 1/6 Validating toolchain and compiling TypeScript for v${version}...`);
  runStep('npx', ['tsc', '--noEmit']);
  runStep('npm', ['run', 'build']);

  // Verify compiled artifacts exist
  const compiledServer = path.join(ROOT, 'dist', 'src', 'server.js');
  const compiledMigration = path.join(ROOT, 'dist', 'migrations', '0001_initial_schema.js');
  if (!fs.existsSync(compiledServer) || !fs.existsSync(compiledMigration)) {
    throw new Error('Compiled dist/src/server.js or dist/migrations/ missing after npm run build.');
  }

  console.log('[release:build] 2/6 Preparing isolated Linux production node_modules via npm ci --omit=dev...');
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-prod-stage-'));

  try {
    fs.copyFileSync(pkgPath, path.join(stageDir, 'package.json'));
    fs.copyFileSync(lockPath, path.join(stageDir, 'package-lock.json'));
    runStep('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], stageDir);

    const prodNodeModules = path.join(stageDir, 'node_modules');
    const prunedCount = pruneNonLinuxPrebuilds(prodNodeModules);
    if (prunedCount > 0) {
      console.log(`[release:build]     Pruned ${prunedCount} non-Linux prebuild entries from staged node_modules.`);
    }
    const nonLinux = detectNonLinuxBinaries(prodNodeModules);
    if (nonLinux.length > 0) {
      throw new Error(`Incompatible non-Linux binaries detected in node_modules: ${nonLinux.join(', ')}`);
    }

    // Validate startup preflight inside clean stage layout before packing
    for (const f of ['app.cjs', '.env.example']) {
      if (fs.existsSync(path.join(ROOT, f))) {
        fs.copyFileSync(path.join(ROOT, f), path.join(stageDir, f));
      }
    }
    let commitSha = 'unknown';
    try {
      commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() || 'unknown';
    } catch {
      // ignore if outside git worktree
    }
    const buildInfoJson =
      JSON.stringify(
        {
          product: pkg.name,
          version,
          commitSha,
          buildTimestampUtc: new Date().toISOString(),
          targetPlatform: 'linux-x64',
          nodeVersion: process.version,
        },
        null,
        2
      ) + '\n';
    fs.writeFileSync(path.join(stageDir, 'BUILD-INFO.json'), buildInfoJson, { mode: 0o644 });
    fs.cpSync(path.join(ROOT, 'bootstrap'), path.join(stageDir, 'bootstrap'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'dist'), path.join(stageDir, 'dist'), { recursive: true });
    const stageAistudio = path.join(stageDir, 'dist', 'public', 'assets', 'aistudio');
    if (fs.existsSync(stageAistudio)) fs.rmSync(stageAistudio, { recursive: true, force: true });

    const preflightOut = runStep(
      process.execPath,
      [
        '-e',
        `process.env.BH_APP_CJS_NO_AUTOBOOT='true'; const app = require('./app.cjs'); const r = app.startupPreflight(process.cwd()); if (!r.ok) { console.error(r.error); process.exit(1); } console.log(JSON.stringify({ ok: r.ok, depsChecked: ${Object.keys(pkg.dependencies || {}).length} }));`,
      ],
      stageDir
    );
    console.log(`[release:build] 3/6 Staged startup preflight passed: ${preflightOut.trim()}`);

    // Clean artifacts/production and prepare output files
    fs.mkdirSync(PROD_ARTIFACTS_DIR, { recursive: true, mode: 0o750 });
    for (const existing of fs.readdirSync(PROD_ARTIFACTS_DIR)) {
      if (/^BasketHunt-CMS-.*\.zip(\.sha256)?$/i.test(existing) && existing !== zipFileName && existing !== `${zipFileName}.sha256`) {
        fs.rmSync(path.join(PROD_ARTIFACTS_DIR, existing), { force: true });
      }
    }

    const zipPath = path.join(PROD_ARTIFACTS_DIR, zipFileName);
    const sha256Path = path.join(PROD_ARTIFACTS_DIR, `${zipFileName}.sha256`);
    const manifestPath = path.join(PROD_ARTIFACTS_DIR, 'release-manifest.json');
    const guidePath = path.join(PROD_ARTIFACTS_DIR, 'INSTALLATION.md');
    const guideText = buildInstallationGuide(version, zipFileName);
    fs.writeFileSync(guidePath, guideText, { mode: 0o644 });

    console.log(`[release:build] 4/6 Writing compiled ZIP archive (${zipFileName})...`);
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(zipPath, { mode: 0o644 });
      const archive = new ZipArchive({ zlib: { level: 9 } });
      out.on('close', () => resolve());
      out.on('error', reject);
      archive.on('error', reject);
      archive.pipe(out);

      // Root files (flat extraction into application root)
      for (const rootFile of ['app.cjs', 'ecosystem.config.cjs', 'package.json', 'package-lock.json', '.env.example', 'README.md']) {
        const full = path.join(ROOT, rootFile);
        if (fs.existsSync(full)) {
          archive.file(full, { name: rootFile });
        }
      }
      archive.append(Buffer.from(guideText, 'utf8'), { name: 'INSTALLATION.md' });
      archive.append(Buffer.from(buildInfoJson, 'utf8'), { name: 'BUILD-INFO.json', mode: 0o644 });

      archive.file(path.join(ROOT, 'scripts/bhcms'), {name:'scripts/bhcms', mode:0o755});
      for (const ext of ['service','timer']) {
        const name = 'deploy/systemd/baskethunt-updater.' + ext;
        archive.file(path.join(ROOT, name), {name, mode:0o644});
      }
      // Directories
      const sections: Array<{ src: string; prefix: string; ignore?: string[] }> = [
        { src: path.join(ROOT, 'bootstrap'), prefix: 'bootstrap' },
        { src: path.join(ROOT, 'scripts'), prefix: 'scripts' },
        { src: path.join(ROOT, 'deploy'), prefix: 'deploy' },
        { src: path.join(ROOT, 'dist'), prefix: 'dist', ignore: ['dist/public/assets/aistudio'] },
        { src: path.join(ROOT, 'public'), prefix: 'public', ignore: ['public/assets/aistudio'] },
        { src: path.join(ROOT, 'views'), prefix: 'views' },
        { src: path.join(ROOT, 'migrations'), prefix: 'migrations' },
        { src: prodNodeModules, prefix: 'node_modules' },
      ];
      for (const sec of sections) {
        const files = collectFiles(sec.src, sec.prefix, sec.ignore || []);
        for (const f of files) {
          archive.file(f.diskPath, { name: f.zipPath, mode: f.mode || 0o644 });
        }
      }

      // Required empty runtime directories & empty log/stderr.log
      for (const dirName of REQUIRED_EMPTY_DIRS) {
        archive.append(Buffer.alloc(0), { name: dirName, mode: 0o750 });
      }
      archive.append(Buffer.alloc(0), { name: 'log/stderr.log', mode: 0o640 });

      void archive.finalize();
    });

    console.log('[release:build] 5/6 Validating ZIP entries, security exclusions, and checksums...');
    const inspection = await inspectZipArchive(zipPath);
    if (!inspection.hasLogStderr) {
      throw new Error('Validation failed: log/stderr.log is missing from generated ZIP.');
    }
    if (inspection.emptyDirsPresent.length !== REQUIRED_EMPTY_DIRS.length) {
      const missingDirs = REQUIRED_EMPTY_DIRS.filter((d) => !inspection.emptyDirsPresent.includes(d));
      throw new Error(`Validation failed: missing empty directories in ZIP: ${missingDirs.join(', ')}`);
    }
    if (inspection.forbiddenHits.length > 0) {
      throw new Error(`Validation failed: forbidden entries found in ZIP: ${inspection.forbiddenHits.join(', ')}`);
    }

    const sizeBytes = fs.statSync(zipPath).size;
    const sha256 = sha256File(zipPath);
    fs.writeFileSync(sha256Path, `${sha256}  ${zipFileName}\n`, { mode: 0o644 });

    const manifest = {
      product: pkg.name,
      version,
      targetPlatform: 'linux-x64',
      minimumNodeVersion: '20.0.0',
      recommendedNodeVersion: '24.x',
      startupFile: 'app.cjs',
      archiveFile: zipFileName,
      archiveSizeBytes: sizeBytes,
      archiveSha256: sha256,
      entryCount: inspection.entryCount,
      generatedAt: new Date().toISOString(),
      runtimeDependencies: Object.keys(pkg.dependencies || {}).sort(),
      requiredRuntimeDirectories: REQUIRED_EMPTY_DIRS,
      requiredFiles: ['app.cjs', 'BUILD-INFO.json', 'package.json', 'package-lock.json', 'log/stderr.log', 'dist/src/server.js'],
      preservesExistingInstallations: false,
      upgradeNote: 'For upgrading an installed site without affecting private/ or database data, use npm run update:build via Update Center.',
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });

    console.log(`[release:build] 6/6 Release build complete!`);
    console.log(`  ZIP:      ${zipPath}`);
    console.log(`  Size:     ${sizeBytes} bytes (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB)`);
    console.log(`  SHA-256:  ${sha256}`);
    console.log(`  Entries:  ${inspection.entryCount}`);

    return {
      version,
      zipPath,
      sha256Path,
      manifestPath,
      guidePath,
      sizeBytes,
      sha256,
      entryCount: inspection.entryCount,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  runReleaseBuild().catch((err) => {
    console.error('[release:build] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
