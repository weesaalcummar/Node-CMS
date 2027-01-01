#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS - Production Branch Tree Builder
 *
 * Assembles an isolated, compiled-only production deployment tree suitable
 * for the `production` Git branch and direct server deployment via:
 *   git clone --branch production --single-branch <repo>
 *   npm ci --omit=dev
 *   pm2 start ecosystem.config.cjs --env production
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok && tok.startsWith('--')) {
      const raw = tok.slice(2);
      const eqIdx = raw.indexOf('=');
      if (eqIdx >= 0) {
        out[raw.slice(0, eqIdx)] = raw.slice(eqIdx + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          out[raw] = next;
          i++;
        } else {
          out[raw] = 'true';
        }
      }
    }
  }
  return out;
}

function getCommitSha() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'local-uncommitted';
  }
}

function copyFiltered(src, dest, excludeRelPrefixes = []) {
  if (!fs.existsSync(src)) return;
  const walk = (curSrc, curDest, rel) => {
    const entries = fs.readdirSync(curSrc, { withFileTypes: true });
    fs.mkdirSync(curDest, { recursive: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (excludeRelPrefixes.some((p) => nextRel === p || nextRel.startsWith(p + '/'))) {
        continue;
      }
      const s = path.join(curSrc, entry.name);
      const d = path.join(curDest, entry.name);
      if (entry.isDirectory()) {
        walk(s, d, nextRel);
      } else if (entry.isFile()) {
        if (/\.(map|ts|tsx|jsx)$/i.test(entry.name)) continue;
        fs.copyFileSync(s, d);
      }
    }
  };
  walk(src, dest, '');
}

function scanTreeForViolations(treeDir, allowBundledNodeModules = false) {
  const violations = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        violations.push(`Forbidden symlink in production tree: ${nextRel}`);
        continue;
      }
      if (entry.isDirectory()) {
        if (allowBundledNodeModules && nextRel === 'node_modules') {
          continue;
        }
        if (
          ['node_modules', '.git'].includes(entry.name) ||
          (!rel && ['src', 'tests', 'tools', 'private', 'shared', 'artifacts', 'docs'].includes(entry.name))
        ) {
          violations.push(`Forbidden directory in production tree: ${nextRel}`);
          continue;
        }
        walk(full, nextRel);
      } else if (entry.isFile()) {
        if (/\.log$/i.test(entry.name)) {
          const st = fs.statSync(full);
          if (nextRel !== 'log/stderr.log' || st.size !== 0) {
            violations.push(`Forbidden or non-empty log file in production tree: ${nextRel} (${st.size} bytes)`);
          }
          continue;
        }
        if (/\.(ts|tsx|jsx|map|sqlite|pem|key|p12|pfx)$/i.test(entry.name)) {
          violations.push(`Forbidden file extension in production tree: ${nextRel}`);
        }
        if (/^\.env($|\.)/i.test(entry.name) && entry.name !== '.env.example') {
          violations.push(`Forbidden env file in production tree: ${nextRel}`);
        }
        if (/\.js$/i.test(entry.name)) {
          const content = fs.readFileSync(full, 'utf8');
          if (/sourceMappingURL=/i.test(content)) {
            violations.push(`Inline or external sourceMappingURL detected in ${nextRel}`);
          }
        }
      }
    }
  };
  walk(treeDir, '');
  const stderrPath = path.join(treeDir, 'log', 'stderr.log');
  if (!fs.existsSync(stderrPath)) {
    violations.push('Missing required empty log/stderr.log in production tree');
  } else if (fs.statSync(stderrPath).size !== 0) {
    violations.push('log/stderr.log must be exactly 0 bytes in fresh production tree');
  }
  return violations;
}

function buildDeploymentMd(version, bundledDeps) {
  return `# BasketHunt Enterprise CMS v${version} — Zero-Install Production Deployment Guide

This \`production\` branch contains the precompiled application, compiled database migrations, runtime templates/assets, empty \`log/stderr.log\`${bundledDeps ? ', and pre-bundled Linux x64 production \`node_modules/\`' : ''}.

## Target Environment
- Ubuntu Linux (Linux x64, glibc)
- OpenLiteSpeed / OLSPanel Node.js AppServer
- Node.js 24 or 26
- MariaDB 10.11+ or MySQL 8.0+
- Startup file: \`app.cjs\`

## OLSPanel Installation (No Terminal Required)
1. Download the precompiled Fresh Installation ZIP (or the \`production\` branch ZIP).
2. Upload and extract it into your hosting application directory.
3. Select Node.js 24 or 26 in OLSPanel.
4. Set **Startup File** to \`app.cjs\`.
5. Start the application.
6. Open your domain in a browser to complete the installation wizard at \`/install\`.

${bundledDeps ? '**Zero-install:** All required production dependencies and empty \`log/stderr.log\` are already included — do NOT run \`npm install\` or \`npm run build\`.' : 'Note: Run \`npm ci --omit=dev\` only if installing from an unbundled tree.'}

## Updates & Log Preservation
- Always update existing installations using the **Update Center** with an **Update ZIP** (never overwrite an existing directory with a Fresh Install ZIP).
- Existing \`log/stderr.log\`, \`private/\`, \`shared/\`, customer uploads, credentials, and installed plugins are preserved across supported updates and rollbacks.
`;
}

const args = parseArgs(process.argv.slice(2));
const bundleDeps = args['bundle-deps'] === 'true' || args['bundle-deps'] === '1';
const outDir = path.resolve(args.out || path.join(ROOT, 'artifacts', 'production-tree'));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = String(pkg.version || '1.0.0').trim();
const commitSha = getCommitSha();
const buildTimestampUtc = new Date().toISOString();

if (!fs.existsSync(path.join(ROOT, 'dist', 'src', 'server.js'))) {
  console.error('[prod:prepare] Missing dist/src/server.js. Run `npm run build` first.');
  process.exit(1);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// 1. Copy compiled dist/ (excluding any aistudio dev assets or source maps)
copyFiltered(path.join(ROOT, 'dist'), path.join(outDir, 'dist'), ['public/assets/aistudio']);

// 2. Copy bootstrap/, scripts/, deploy/
copyFiltered(path.join(ROOT, 'bootstrap'), path.join(outDir, 'bootstrap'));
copyFiltered(path.join(ROOT, 'scripts'), path.join(outDir, 'scripts'));
copyFiltered(path.join(ROOT, 'deploy'), path.join(outDir, 'deploy'));

// 3. Copy root production runtime files & generate production-only package manifest + lockfile
for (const file of ['app.cjs', 'ecosystem.config.cjs', '.env.example']) {
  const srcFile = path.join(ROOT, file);
  if (fs.existsSync(srcFile)) {
    fs.copyFileSync(srcFile, path.join(outDir, file));
  }
}

const prodPkg = {
  name: pkg.name,
  private: true,
  version: pkg.version,
  type: pkg.type || 'module',
  engines: pkg.engines || { node: '>=20.0.0' },
  scripts: {
    start: 'node app.cjs',
    preview: 'node app.cjs',
    'migrate:prod': 'node dist/src/database/migrate-cli.js',
    bhcms: 'node dist/src/cli/bhcms.js',
  },
  dependencies: pkg.dependencies || {},
  ...(pkg.overrides ? { overrides: pkg.overrides } : {}),
};
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(prodPkg, null, 2) + '\n');
fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(outDir, 'package-lock.json'));
execFileSync('npm', ['install', '--package-lock-only', '--omit=dev', '--no-audit', '--no-fund'], {
  cwd: outDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});

// 4. Always create empty log/stderr.log (0750 / 0640) before Node.js starts (OpenLiteSpeed requirement)
const prodLogDir = path.join(outDir, 'log');
fs.mkdirSync(prodLogDir, { recursive: true, mode: 0o750 });
const prodStderrFile = path.join(prodLogDir, 'stderr.log');
fs.writeFileSync(prodStderrFile, '', { mode: 0o640 });

function pruneNonLinuxPrebuilds(nodeModulesDir) {
  let removed = 0;
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      // Remove ALL symlinks (e.g., node_modules/.bin/*) because extractTarGzSecure()
      // strictly rejects symlinks inside downloaded production release archives.
      if (entry.isSymbolicLink()) {
        fs.rmSync(full, { force: true });
        removed += 1;
        continue;
      }
      if (entry.isDirectory()) {
        // Remove non-Linux prebuilds AND third-party test fixture dirs containing spaces/non-ASCII/symlinks
        // that break `unzip` or checksum tools on GitHub branch archives.
        if (
          entry.name === '.bin' ||
          /^(win32|darwin|android|ios)-/i.test(entry.name) ||
          /^(sharp-libvips-linuxmusl-x64|sharp-linuxmusl-x64|sharp-wasm32)$/i.test(entry.name) ||
          (entry.name === 'fixtures' && /\/test\/fixtures$/.test(full.replace(/\\/g, '/')))
        ) {
          fs.rmSync(full, { recursive: true, force: true });
          removed += 1;
          continue;
        }
        walk(full);
      } else if (entry.isFile() && /\.(exe|dll|dylib|pdb)$/i.test(entry.name)) {
        fs.rmSync(full, { force: true });
        removed += 1;
      }
    }
  };
  walk(nodeModulesDir);
  return removed;
}

// Optionally bundle isolated Linux x64 production-only node_modules
if (bundleDeps) {
  console.log('[prod:prepare] Bundling isolated Linux x64 production node_modules (npm ci --omit=dev)...');
  execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--os=linux', '--cpu=x64'], {
    cwd: outDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pruned = pruneNonLinuxPrebuilds(path.join(outDir, 'node_modules'));
  if (pruned > 0) {
    console.log(`[prod:prepare] Pruned ${pruned} non-Linux prebuild entries from bundled node_modules.`);
  }
}

// 5. Write production-specific .gitignore, VERSION, BUILD-INFO.json, DEPLOYMENT.md
fs.writeFileSync(
  path.join(outDir, '.gitignore'),
  [
    bundleDeps ? '# node_modules/ intentionally included for zero-install production branch' : 'node_modules/',
    'private/',
    'shared/',
    'releases/',
    'log/*',
    '!log/stderr.log',
    '*.log',
    '!log/stderr.log',
    '*.sqlite*',
    '.env*',
    '!.env.example',
    '.DS_Store',
    '',
  ].join('\n')
);
fs.writeFileSync(path.join(outDir, 'VERSION'), `${version}\n`);
const explicitMetaPath = path.join(ROOT, 'docs', 'releases', `${version}.json`);
const releaseMeta = fs.existsSync(explicitMetaPath)
  ? JSON.parse(fs.readFileSync(explicitMetaPath, 'utf8'))
  : {
      version,
      releaseDate: buildTimestampUtc.slice(0, 10),
      releaseTitle: `BasketHunt CMS v${version}`,
      releaseType: 'Maintenance & Security Update',
      summary: `BasketHunt Enterprise CMS v${version} compiled production release.`,
      minCompatibleVersion: '',
      cumulativeUpgradeSupported: false,
      restartRequired: true,
      migrationRequired: fs.existsSync(path.join(ROOT, 'migrations')) && fs.readdirSync(path.join(ROOT, 'migrations')).length > 0,
    };
fs.writeFileSync(path.join(outDir, 'release-metadata.json'), JSON.stringify(releaseMeta, null, 2) + '\n');
fs.writeFileSync(
  path.join(outDir, 'BUILD-INFO.json'),
  JSON.stringify(
    {
      product: pkg.name,
      version,
      commitSha,
      buildTimestampUtc,
      nodeVersionRequired: pkg.engines?.node || '>=20.0.0',
      entryPoint: 'app.cjs',
      pm2Config: 'ecosystem.config.cjs',
      migrationCli: 'dist/src/database/migrate-cli.js',
      bundledDependencies: bundleDeps,
      stderrPlaceholderBytes: 0,
    },
    null,
    2
  ) + '\n'
);
fs.writeFileSync(path.join(outDir, 'DEPLOYMENT.md'), buildDeploymentMd(version, bundleDeps));

// 6. Strict validation scan (+ complete bundled dependency inventory check)
const violations = scanTreeForViolations(outDir, bundleDeps);
if (bundleDeps) {
  const nmDir = path.join(outDir, 'node_modules');
  if (!fs.existsSync(nmDir)) {
    violations.push('Missing bundled node_modules/ directory when --bundle-deps is enabled.');
  } else {
    for (const depName of Object.keys(pkg.dependencies || {})) {
      const depPkgPath = path.join(nmDir, depName, 'package.json');
      if (!fs.existsSync(depPkgPath)) {
        violations.push(`Missing required production dependency in bundled node_modules/: ${depName}`);
      }
    }
  }
}
if (violations.length > 0) {
  console.error('[prod:prepare] Production tree validation FAILED:');
  for (const v of violations) console.error('  -', v);
  process.exit(1);
}

console.log(`[prod:prepare] Production tree ready at ${outDir} (v${version}, sha=${commitSha.slice(0, 12)})`);
