#!/usr/bin/env node
/**
 * Builds the two independent zero-install artifacts for Phase 5.3A validation:
 *   Artifact A — Production Branch Git Archive (from an isolated temp Git repo)
 *   Artifact B — Official Fresh Installation ZIP (via npm run release:build)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const OUT_DIR = path.resolve(process.env.ARTIFACT_OUT_DIR || path.join(ROOT, 'artifacts', 'phase-5-3a'));
fs.mkdirSync(OUT_DIR, { recursive: true });

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function run(cmd, args, cwd = ROOT) {
  return execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = String(pkg.version || '1.1.8').trim();

// --- Artifact B: Official Fresh Installation ZIP ---
console.log('[artifacts] Building Artifact B (Official Fresh Installation ZIP)...');
run('npm', ['run', 'release:build']);
const freshZipSrc = path.join(ROOT, 'artifacts', 'production', `BasketHunt-CMS-v${version}-linux-x64.zip`);
const freshZipDst = path.join(OUT_DIR, `BasketHunt-CMS-v${version}-linux-x64.zip`);
fs.copyFileSync(freshZipSrc, freshZipDst);
const freshSha = sha256File(freshZipDst);
fs.writeFileSync(`${freshZipDst}.sha256`, `${freshSha}  ${path.basename(freshZipDst)}\n`);

// --- Artifact A: Production Branch Git Archive ---
console.log('[artifacts] Building Artifact A (Production Branch Git Archive via isolated temp Git repo)...');
const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-git-archive-stage-'));
const gitRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-git-archive-repo-'));
try {
  run('node', ['tools/prepare-production-tree.mjs', '--out', stageDir, '--bundle-deps']);

  // Verify zero-byte stderr.log and node_modules exist before committing
  const stderrPath = path.join(stageDir, 'log', 'stderr.log');
  if (!fs.existsSync(stderrPath) || fs.statSync(stderrPath).size !== 0) {
    throw new Error('log/stderr.log missing or non-empty in staged production tree');
  }
  if (!fs.existsSync(path.join(stageDir, 'node_modules', 'fastify'))) {
    throw new Error('Bundled node_modules/fastify missing in staged production tree');
  }

  run('git', ['init', '-b', 'production'], gitRepoDir);
  run('git', ['config', 'user.name', 'ci-validator'], gitRepoDir);
  run('git', ['config', 'user.email', 'ci-validator@baskethunt.local'], gitRepoDir);

  fs.cpSync(stageDir, gitRepoDir, { recursive: true });
  run('git', ['add', '-A'], gitRepoDir);
  run('git', ['add', '-f', 'log/stderr.log', 'node_modules'], gitRepoDir);
  run('git', ['commit', '-m', `chore(production): isolated validation snapshot v${version}`], gitRepoDir);

  // Inspect committed Git tree to guarantee node_modules and log/stderr.log are tracked
  const trackedStderr = execFileSync('git', ['ls-tree', '-l', 'HEAD', 'log/stderr.log'], {
    cwd: gitRepoDir,
    encoding: 'utf8',
  }).trim();
  if (!trackedStderr.includes('log/stderr.log') || !/\s0\t/.test(trackedStderr)) {
    throw new Error(`Unexpected git ls-tree for log/stderr.log: ${trackedStderr}`);
  }
  const trackedNmCount = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD', 'node_modules'], {
    cwd: gitRepoDir,
    encoding: 'utf8',
  }).trim().split('\n').filter(Boolean).length;
  if (trackedNmCount < 100) {
    throw new Error(`Too few node_modules files tracked in git archive (${trackedNmCount})`);
  }

  // Generate GitHub-equivalent branch ZIP with wrapper prefix directory
  const gitZipDst = path.join(OUT_DIR, `Node-CMS-production-v${version}.zip`);
  run('git', ['archive', '--format=zip', '--prefix=Node-CMS-production/', '--output', gitZipDst, 'HEAD'], gitRepoDir);
  const gitSha = sha256File(gitZipDst);
  fs.writeFileSync(`${gitZipDst}.sha256`, `${gitSha}  ${path.basename(gitZipDst)}\n`);

  const manifest = {
    version,
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    artifacts: {
      gitArchive: {
        file: path.basename(gitZipDst),
        sha256: gitSha,
        sizeBytes: fs.statSync(gitZipDst).size,
        trackedNodeModulesFiles: trackedNmCount,
        stderrLogLsTree: trackedStderr,
      },
      freshZip: {
        file: path.basename(freshZipDst),
        sha256: freshSha,
        sizeBytes: fs.statSync(freshZipDst).size,
      },
    },
  };
  fs.writeFileSync(path.join(OUT_DIR, 'artifact-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log('[artifacts] Ready:', JSON.stringify(manifest, null, 2));
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(gitRepoDir, { recursive: true, force: true });
}
