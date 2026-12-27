/**
 * BasketHunt Enterprise CMS - Full Manual Update Package Builder (npm run update:release)
 *
 * Builds a standalone, backward-compatible manual update ZIP under:
 *   artifacts/updates/BasketHunt-CMS-v<version>-update.zip
 *
 * Compatible with v1.0.0+ Update Center manual ZIP upload without requiring
 * external tar, git, or server-side npm installation.
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSignedUpdatePackage } from './update-builder.js';
import { parseAndValidateEd25519PublicKey } from '../src/updater/crypto.js';

const ROOT = process.cwd();
const UPDATES_ARTIFACTS_DIR = path.join(ROOT, 'artifacts', 'updates');

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok?.startsWith('--')) {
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

function runStep(cmd: string, args: string[], cwd = ROOT): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function pruneNonLinuxPrebuilds(nodeModulesDir: string): number {
  const prebuildsRoot = path.join(nodeModulesDir, 'prebuild-install');
  void prebuildsRoot;
  let removed = 0;
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (
          /^(darwin|win32)-(arm64|x64|ia32)$/i.test(entry.name) ||
          entry.name === 'darwin' ||
          entry.name === 'win32' ||
          /^(sharp-libvips-linuxmusl-x64|sharp-linuxmusl-x64|sharp-wasm32)$/i.test(entry.name)
        ) {
          fs.rmSync(full, { recursive: true, force: true });
          removed++;
          continue;
        }
        walk(full);
      } else if (entry.isFile()) {
        if (/\.(dylib|exe|dll|pem|key|map)$/i.test(entry.name)) {
          fs.rmSync(full, { force: true });
          removed++;
        }
      }
    }
  };
  walk(nodeModulesDir);
  return removed;
}

export async function runUpdateReleaseBuild(options?: {
  privateKeyPem?: string;
  minVersion?: string;
  maxVersion?: string;
  outZip?: string;
}): Promise<{
  outputZip: string;
  sha256Path: string;
  sha256: string;
  sizeBytes: number;
  version: string;
  signed: boolean;
  keyId: string | null;
}> {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    engines?: { node?: string };
  };
  const version = String(pkg.version || '1.1.1').trim();
  const minVersion = options?.minVersion || '1.0.0';
  const maxVersion = options?.maxVersion || '1.9.9';
  const zipFileName = `BasketHunt-CMS-v${version}-update.zip`;
  const outputZip = path.resolve(options?.outZip || path.join(UPDATES_ARTIFACTS_DIR, zipFileName));

  console.log(`[update:release] 1/4 Building compiled TypeScript & assets for v${version}...`);
  runStep('npx', ['tsc', '--noEmit']);
  runStep('npm', ['run', 'build']);

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-update-stage-'));
  try {
    const releaseStage = path.join(stageDir, 'release');
    fs.mkdirSync(releaseStage, { recursive: true });

    console.log('[update:release] 2/4 Staging isolated Linux x64 production node_modules (including tar-stream)...');
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(releaseStage, 'package.json'));
    fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(releaseStage, 'package-lock.json'));
    runStep('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--os=linux', '--cpu=x64'], releaseStage);
    const pruned = pruneNonLinuxPrebuilds(path.join(releaseStage, 'node_modules'));
    if (pruned > 0) {
      console.log(`[update:release]     Pruned ${pruned} non-Linux/forbidden files from node_modules.`);
    }

    // Copy compiled runtime, views, public assets, and migrations
    fs.cpSync(path.join(ROOT, 'dist'), path.join(releaseStage, 'dist'), { recursive: true });
    const aistudioDist = path.join(releaseStage, 'dist', 'public', 'assets', 'aistudio');
    if (fs.existsSync(aistudioDist)) fs.rmSync(aistudioDist, { recursive: true, force: true });

    fs.cpSync(path.join(ROOT, 'views'), path.join(releaseStage, 'views'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'public'), path.join(releaseStage, 'public'), { recursive: true });
    const aistudioPub = path.join(releaseStage, 'public', 'assets', 'aistudio');
    if (fs.existsSync(aistudioPub)) fs.rmSync(aistudioPub, { recursive: true, force: true });

    fs.cpSync(path.join(ROOT, 'migrations'), path.join(releaseStage, 'migrations'), { recursive: true });

    let commitSha = 'unknown';
    try {
      commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() || 'unknown';
    } catch {
      // ignore outside git
    }

    fs.writeFileSync(
      path.join(releaseStage, 'BUILD-INFO.json'),
      JSON.stringify(
        {
          product: pkg.name,
          version,
          commitSha,
          buildTimestampUtc: new Date().toISOString(),
          targetPlatform: 'linux-x64',
          nodeVersionRequired: pkg.engines?.node || '>=20.0.0',
        },
        null,
        2
      ) + '\n'
    );
    fs.writeFileSync(
      path.join(releaseStage, 'release.json'),
      JSON.stringify({ product: pkg.name, version }, null, 2) + '\n'
    );

    console.log(`[update:release] 3/4 Packing ${path.basename(outputZip)}...`);
    const built = await buildSignedUpdatePackage({
      version,
      minimumVersion: minVersion,
      maximumVersion: maxVersion,
      minimumNodeVersion: '20.0.0',
      description: `BasketHunt Enterprise CMS v${version} manual update package (includes pure-Node tar-stream extraction and all v1.1.0 enterprise features)`,
      releaseDir: releaseStage,
      changelogPath: path.join(ROOT, 'docs', 'CHANGELOG.md'),
      outputZip,
      privateKeyPem: options?.privateKeyPem,
      packageType: 'core-update',
      supportedDrivers: ['mariadb', 'sqlite'],
      requiresRestart: true,
    });

    const zipBytes = fs.readFileSync(built.outputZip);
    const sha256 = crypto.createHash('sha256').update(zipBytes).digest('hex');
    const sha256Path = `${built.outputZip}.sha256`;
    fs.writeFileSync(sha256Path, `${sha256}  ${path.basename(built.outputZip)}\n`, { mode: 0o644 });

    let keyId: string | null = null;
    if (options?.privateKeyPem) {
      const pubPem = crypto
        .createPublicKey(crypto.createPrivateKey(options.privateKeyPem))
        .export({ type: 'spki', format: 'pem' })
        .toString();
      keyId = parseAndValidateEd25519PublicKey(pubPem).keyId;
    }

    console.log(`[update:release] 4/4 Complete!`);
    console.log(`  ZIP:     ${built.outputZip}`);
    console.log(`  Size:    ${zipBytes.length} bytes (${(zipBytes.length / 1024 / 1024).toFixed(2)} MB)`);
    console.log(`  Entries: ${built.fileCount}`);
    console.log(`  SHA-256: ${sha256}`);
    console.log(`  Signed:  ${keyId ? `yes (keyId=${keyId})` : 'unsigned (run npm run update:sign -- --zip ... --key <priv.pem>)'}`);

    return {
      outputZip: built.outputZip,
      sha256Path,
      sha256,
      sizeBytes: zipBytes.length,
      version,
      signed: Boolean(keyId),
      keyId,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('build-update-release.ts');
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const keyPem =
    args.key && fs.existsSync(args.key)
      ? fs.readFileSync(args.key, 'utf8')
      : process.env.BH_RELEASE_SIGNING_KEY?.trim() || undefined;
  runUpdateReleaseBuild({
    privateKeyPem: keyPem,
    minVersion: args.min,
    maxVersion: args.max,
    outZip: args.out,
  }).catch((err) => {
    console.error('[update:release] Failed:', err);
    process.exit(1);
  });
}
