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
      const k = tok.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[k] = next;
        i++;
      } else {
        out[k] = 'true';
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

function scanTreeForViolations(treeDir) {
  const violations = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (
          ['node_modules', '.git'].includes(entry.name) ||
          (!rel && ['src', 'tests', 'tools', 'private', 'shared', 'artifacts', 'docs'].includes(entry.name))
        ) {
          violations.push(`Forbidden directory in production tree: ${nextRel}`);
          continue;
        }
        walk(full, nextRel);
      } else if (entry.isFile()) {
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
  return violations;
}

function buildDeploymentMd(version) {
  return `# BasketHunt Enterprise CMS v${version} — Production Deployment Guide

This \`production\` branch contains **only** the precompiled application, compiled database migrations, runtime templates/assets, PM2 ecosystem configuration, and production package manifests.

## Requirements
- Ubuntu 24.04 LTS (or Linux x64)
- Node.js 20+ / 22+ / 24 LTS
- MariaDB 10.6+ or MySQL 8.0+
- PM2 + OpenLiteSpeed / OLSPanel reverse proxy

## First-Time Deployment
\`\`\`bash
git clone --branch production --single-branch <repository-url> baskethunt-cms
cd baskethunt-cms
npm ci --omit=dev
cp .env.example .env
# Edit .env (PORT, HOST=127.0.0.1, TRUST_PROXY=true, APP_URL, COOKIE_SECURE=true)
pm2 start ecosystem.config.cjs --env production
pm2 save
\`\`\`
Open your domain to complete the 8-step web installer at \`/install\`.

## Database Migrations
Migrations run automatically on startup when installed, or can be verified manually:
\`\`\`bash
node dist/src/database/migrate-cli.js
\`\`\`

## Updating Production
\`\`\`bash
git pull origin production
npm ci --omit=dev
node dist/src/database/migrate-cli.js
pm2 reload ecosystem.config.cjs --env production
\`\`\`

## Rollback
\`\`\`bash
git checkout <previous-production-commit-sha>
npm ci --omit=dev
pm2 reload ecosystem.config.cjs --env production
\`\`\`
`;
}

const args = parseArgs(process.argv.slice(2));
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
};
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(prodPkg, null, 2) + '\n');
fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(outDir, 'package-lock.json'));
execFileSync('npm', ['install', '--package-lock-only', '--omit=dev', '--no-audit', '--no-fund'], {
  cwd: outDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});

// 4. Write production-specific .gitignore, VERSION, BUILD-INFO.json, DEPLOYMENT.md
fs.writeFileSync(
  path.join(outDir, '.gitignore'),
  [
    'node_modules/',
    'private/',
    'shared/',
    'releases/',
    'log/',
    '*.log',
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
    },
    null,
    2
  ) + '\n'
);
fs.writeFileSync(path.join(outDir, 'DEPLOYMENT.md'), buildDeploymentMd(version));

// 5. Strict validation scan
const violations = scanTreeForViolations(outDir);
if (violations.length > 0) {
  console.error('[prod:prepare] Production tree validation FAILED:');
  for (const v of violations) console.error('  -', v);
  process.exit(1);
}

console.log(`[prod:prepare] Production tree ready at ${outDir} (v${version}, sha=${commitSha.slice(0, 12)})`);
