#!/usr/bin/env node
/**
 * Builds the standalone single-file BasketHunt CMS Bootstrap Installer
 * at artifacts/bootstrap/app.cjs (+ app.cjs.sha256).
 *
 * Usage:
 *   node tools/build-bootstrap-installer.mjs
 *   node tools/build-bootstrap-installer.mjs --pub /path/to/release-signing.pub.pem \
 *     --manifest-url https://releases.baskethunt.com/cms/stable/release-manifest.json \
 *     --allowed-origins https://releases.baskethunt.com,https://github.com,https://objects.githubusercontent.com
 *
 * Refuses to embed private keys or GitHub PATs.
 * Verifies zero non-builtin require() calls.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function getArg(flag, fallback = '') {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const repoRoot = process.cwd();
const templatePath = path.join(repoRoot, 'tools', 'bootstrap-installer', 'template.cjs');
const defaultPubPath = path.join(repoRoot, 'config', 'bootstrap-signing.pub.pem');
const outPath = path.resolve(getArg('--out', path.join(repoRoot, 'artifacts', 'bootstrap', 'app.cjs')));
const pubPath = getArg('--pub', fs.existsSync(defaultPubPath) ? defaultPubPath : '');
const manifestUrl = getArg(
  '--manifest-url',
  'https://github.com/weesaalcummar/Node-CMS/releases/latest/download/bootstrap-manifest.json'
);
const defaultOrigins = 'https://github.com,https://objects.githubusercontent.com,https://release-assets.githubusercontent.com';
const allowedOrigins = getArg('--allowed-origins', defaultOrigins).split(',').map((s) => s.trim()).filter(Boolean);
const allowLoopbackHttp = args.includes('--allow-loopback-http');

let publicKeyPem = '';
let publicKeyId = '';
if (pubPath) {
  publicKeyPem = fs.readFileSync(path.resolve(pubPath), 'utf8').trim();
  if (/PRIVATE KEY/i.test(publicKeyPem)) {
    console.error('ERROR: Refusing to embed a private key inside distributable app.cjs.');
    process.exit(1);
  }
  const pubObj = crypto.createPublicKey(publicKeyPem);
  if (pubObj.asymmetricKeyType !== 'ed25519') {
    console.error(`ERROR: Expected Ed25519 public key, got ${pubObj.asymmetricKeyType}.`);
    process.exit(1);
  }
  publicKeyId = crypto.createHash('sha256').update(publicKeyPem).digest('hex').slice(0, 16);
}

const config = {
  product: 'baskethunt-cms',
  channel: 'stable',
  manifestUrl,
  allowedOrigins,
  publicKeyPem,
  publicKeyId,
  maxArchiveBytes: 250 * 1024 * 1024,
  maxExtractedBytes: 900 * 1024 * 1024,
  maxEntryCount: 50000,
  minFreeDiskBytes: 512 * 1024 * 1024,
  maxRetries: 3,
  allowLoopbackHttp,
};

const template = fs.readFileSync(templatePath, 'utf8');
const startMarker = 'const EMBEDDED_CONFIG = /*__BH_BOOTSTRAP_CONFIG__*/ {';
const startIdx = template.indexOf(startMarker);
if (startIdx < 0) {
  console.error('ERROR: Could not locate EMBEDDED_CONFIG marker in template.cjs');
  process.exit(1);
}
const endIdx = template.indexOf('\n};', startIdx);
if (endIdx < 0) {
  console.error('ERROR: Could not locate end of EMBEDDED_CONFIG block in template.cjs');
  process.exit(1);
}

const output =
  template.slice(0, startIdx) +
  `const EMBEDDED_CONFIG = ${JSON.stringify(config, null, 2)};` +
  template.slice(endIdx + 3);

// Security audit of generated single-file installer
if (/BEGIN [A-Z ]*PRIVATE KEY/i.test(output)) {
  console.error('ERROR: Generated app.cjs contains private key material.');
  process.exit(1);
}
if (/(github_pat_|ghp_)[A-Za-z0-9_]{10,}/.test(output)) {
  console.error('ERROR: Generated app.cjs contains a GitHub token.');
  process.exit(1);
}
const reqMatches = [...output.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
const nonBuiltin = reqMatches.filter((m) => !m.startsWith('node:'));
if (nonBuiltin.length > 0) {
  console.error(`ERROR: Generated app.cjs contains non-builtin require(s): ${nonBuiltin.join(', ')}`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, output, { mode: 0o644 });
const buf = fs.readFileSync(outPath);
const sha = crypto.createHash('sha256').update(buf).digest('hex');
fs.writeFileSync(`${outPath}.sha256`, `${sha}  ${path.basename(outPath)}\n`, { mode: 0o644 });

console.log(JSON.stringify({
  ok: true,
  output: outPath,
  sizeBytes: buf.length,
  sha256: sha,
  builtinModules: [...new Set(reqMatches)].sort(),
  publicKeyConfigured: Boolean(publicKeyPem),
  publicKeyId: publicKeyId || null,
}, null, 2));
