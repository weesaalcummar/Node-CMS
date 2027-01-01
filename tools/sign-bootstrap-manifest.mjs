#!/usr/bin/env node
/**
 * Generates and Ed25519-signs bootstrap-manifest.json (+ .sig) for a compiled
 * BasketHunt Enterprise CMS bootstrap tar.gz archive.
 *
 * Usage:
 *   node tools/sign-bootstrap-manifest.mjs \
 *     --tree /path/to/prod-stage \
 *     --archive /path/to/BasketHunt-CMS-v1.1.13-linux-x64.tar.gz \
 *     --version 1.1.13 \
 *     --commit <40-char-sha> \
 *     --key /path/to/bootstrap.priv.pem \
 *     --out-dir /path/to/bootstrap-assets \
 *     [--repo weesaalcummar/Node-CMS] \
 *     [--archive-url https://...] \
 *     [--os linux] [--arch x64]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function getArg(flag, fallback = '') {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const treeDir = path.resolve(getArg('--tree'));
const archivePath = path.resolve(getArg('--archive'));
const version = getArg('--version').replace(/^v/i, '').trim();
const sourceCommitSha = getArg('--commit').trim();
const keyPath = path.resolve(getArg('--key'));
const outDir = path.resolve(getArg('--out-dir', path.dirname(archivePath)));
const repo = getArg('--repo', 'weesaalcummar/Node-CMS').trim();
const osName = getArg('--os', 'linux').trim();
const archName = getArg('--arch', 'x64').trim();

if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) {
  console.error(`ERROR: Invalid stable semver version: ${version}`);
  process.exit(1);
}
if (!fs.existsSync(archivePath)) {
  console.error(`ERROR: Archive not found: ${archivePath}`);
  process.exit(1);
}
if (!fs.existsSync(keyPath)) {
  console.error(`ERROR: Private signing key not found: ${keyPath}`);
  process.exit(1);
}

const archiveName = path.basename(archivePath);
const archiveUrl = getArg(
  '--archive-url',
  `https://github.com/${repo}/releases/download/v${version}/${archiveName}`
);

function countTree(dir) {
  let fileCount = 0;
  let totalBytes = 0;
  function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        fileCount++;
        totalBytes += fs.statSync(full).size;
      }
    }
  }
  if (fs.existsSync(dir)) walk(dir);
  return { fileCount, totalBytes };
}

const privPem = fs.readFileSync(keyPath, 'utf8');
const privKey = crypto.createPrivateKey(privPem);
if (privKey.asymmetricKeyType !== 'ed25519') {
  console.error(`ERROR: Expected Ed25519 private key, got ${privKey.asymmetricKeyType}.`);
  process.exit(1);
}
const pubKeyObj = crypto.createPublicKey(privKey);
const pubPem = pubKeyObj.export({ type: 'spki', format: 'pem' }).toString().trim();
const signingKeyId = crypto.createHash('sha256').update(pubPem).digest('hex').slice(0, 16);

const archiveStat = fs.statSync(archivePath);
const archiveSha256 = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
const treeStats = countTree(treeDir);
const publishedAt = new Date().toISOString();
const buildId = `${version}-b${publishedAt.replace(/[-:TZ.]/g, '').slice(0, 14)}.${(sourceCommitSha || '00000000').slice(0, 8)}`;

const manifest = {
  schemaVersion: 1,
  product: 'baskethunt-cms',
  channel: 'stable',
  version,
  sourceCommitSha: sourceCommitSha || '0'.repeat(40),
  buildId,
  publishedAt,
  os: osName,
  arch: archName,
  supportedNodeVersions: ['24', '26'],
  format: 'tar.gz',
  archiveName,
  archiveUrl,
  archiveBytes: archiveStat.size,
  archiveSha256,
  extractedFileCount: treeStats.fileCount,
  extractedBytes: treeStats.totalBytes,
  signingKeyId,
  entryPoint: 'app.cjs',
  minInstallerVersion: '1.0.0',
};

fs.mkdirSync(outDir, { recursive: true });
const manifestPath = path.join(outDir, 'bootstrap-manifest.json');
const sigPath = path.join(outDir, 'bootstrap-manifest.json.sig');
const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
const sigBuf = crypto.sign(null, manifestBytes, privKey);
const verified = crypto.verify(null, manifestBytes, pubKeyObj, sigBuf);
if (!verified) {
  console.error('ERROR: Self-verification of bootstrap manifest signature failed!');
  process.exit(1);
}

fs.writeFileSync(manifestPath, manifestBytes, { mode: 0o644 });
fs.writeFileSync(sigPath, sigBuf.toString('base64') + '\n', { mode: 0o644 });

console.log(JSON.stringify({
  ok: true,
  manifestPath,
  sigPath,
  version,
  signingKeyId,
  archiveBytes: archiveStat.size,
  archiveSha256,
  extractedFileCount: treeStats.fileCount,
  signatureVerified: verified,
}, null, 2));
