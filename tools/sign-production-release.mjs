#!/usr/bin/env node
/**
 * BasketHunt Enterprise CMS — Local Production Ed25519 Release Signing Utility (AUD-01)
 *
 * Compatible with v1.1.8/v1.1.9 installed GitReleaseService (`RELEASE-SIGNATURE.sig`
 * over exact `BUILD-INFO.json` bytes) AND adds full-tree integrity via
 * `RELEASE-CHECKSUMS.sha256` + `RELEASE-CHECKSUMS.sig`.
 *
 * Usage:
 *   node tools/sign-production-release.mjs keygen --out-dir /secure/outside/repo
 *   node tools/sign-production-release.mjs sign   --tree <prod-tree> --key <priv.pem>
 *   node tools/sign-production-release.mjs verify --tree <prod-tree> --pub <pub.pem>
 *
 * Never writes private keys inside the repository. Never prints private key contents.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const cmd = args[0] || '';
function getArg(flag) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : '';
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function listFilesSorted(rootDir) {
  const files = [];
  const symlinks = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (nextRel === '.git' || nextRel.startsWith('.git/')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        symlinks.push(nextRel);
        continue;
      }
      if (entry.isDirectory()) {
        walk(full, nextRel);
      } else if (entry.isFile()) {
        if (nextRel === 'RELEASE-CHECKSUMS.sha256' || nextRel === 'RELEASE-CHECKSUMS.sig' || nextRel === 'RELEASE-SIGNATURE.sig') continue;
        files.push(nextRel);
      }
    }
  };
  walk(rootDir, '');
  files.sort();
  return { files, symlinks };
}

function isInsideRepo(targetPath) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const resolvedTarget = path.resolve(targetPath);
    const resolvedTop = path.resolve(top);
    return resolvedTarget === resolvedTop || resolvedTarget.startsWith(resolvedTop + path.sep);
  } catch {
    return false;
  }
}

if (cmd === 'keygen') {
  const outDir = path.resolve(getArg('--out-dir'));
  if (!outDir) { console.error('ERROR: --out-dir is required'); process.exit(1); }
  if (isInsideRepo(outDir)) {
    console.error('ERROR: Refusing to generate production private signing key inside the Git repository.');
    process.exit(1);
  }
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const privPath = path.join(outDir, 'release-signing.priv.pem');
  const pubPath = path.join(outDir, 'release-signing.pub.pem');
  if (fs.existsSync(privPath)) {
    console.error(`ERROR: Refusing to overwrite existing key at ${privPath}`);
    process.exit(1);
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  fs.writeFileSync(privPath, privPem, { mode: 0o600 });
  fs.writeFileSync(pubPath, pubPem, { mode: 0o644 });
  const fp = sha256(pubPem.trim());
  console.log(JSON.stringify({ ok: true, privateKeyPath: privPath, publicKeyPath: pubPath, keyId: fp.slice(0, 16), fingerprintSha256: fp }, null, 2));
} else if (cmd === 'sign') {
  const treeDir = path.resolve(getArg('--tree'));
  const keyPath = path.resolve(getArg('--key'));
  if (!treeDir || !fs.existsSync(treeDir)) { console.error('ERROR: valid --tree is required'); process.exit(1); }
  if (!keyPath || !fs.existsSync(keyPath)) { console.error('ERROR: valid --key is required'); process.exit(1); }

  const buildInfoPath = path.join(treeDir, 'BUILD-INFO.json');
  if (!fs.existsSync(buildInfoPath)) { console.error('ERROR: missing BUILD-INFO.json in tree'); process.exit(1); }

  // Safeguard: fail automatically when BUILD-INFO.json claims bundledDependencies:true
  // (or --require-deps is passed) and any production dependency is missing from node_modules/.
  const buildInfo = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
  const pkgPath = path.join(treeDir, 'package.json');
  if ((buildInfo.bundledDependencies === true || args.includes('--require-deps')) && fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const nmDir = path.join(treeDir, 'node_modules');
    if (!fs.existsSync(nmDir)) {
      console.error('ERROR: Refusing to sign tree: bundledDependencies is true but node_modules/ is missing.');
      process.exit(1);
    }
    const missing = Object.keys(pkg.dependencies || {}).filter((d) => !fs.existsSync(path.join(nmDir, d, 'package.json')));
    if (missing.length > 0) {
      console.error(`ERROR: Refusing to sign tree: missing production dependencies in node_modules/: ${missing.join(', ')}`);
      process.exit(1);
    }
  }

  const { files, symlinks } = listFilesSorted(treeDir);
  if (symlinks.length > 0) {
    console.error(`ERROR: Refusing to sign tree containing ${symlinks.length} symlink(s): ${symlinks.slice(0, 5).join(', ')}`);
    process.exit(1);
  }

  const lines = files.map((rel) => `${sha256(fs.readFileSync(path.join(treeDir, rel)))}  ${rel}`);
  const checksumsBuf = Buffer.from(lines.join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(treeDir, 'RELEASE-CHECKSUMS.sha256'), checksumsBuf, { mode: 0o644 });

  const privKey = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
  const pubPem = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'pem' }).toString();
  const buildInfoBytes = fs.readFileSync(buildInfoPath);

  // Exact format verified by v1.1.8/v1.1.9 GitReleaseService (base64 Ed25519 signature over BUILD-INFO.json)
  const buildSigB64 = crypto.sign(null, buildInfoBytes, privKey).toString('base64');
  const checksSigB64 = crypto.sign(null, checksumsBuf, privKey).toString('base64');
  fs.writeFileSync(path.join(treeDir, 'RELEASE-SIGNATURE.sig'), buildSigB64 + '\n', { mode: 0o644 });
  fs.writeFileSync(path.join(treeDir, 'RELEASE-CHECKSUMS.sig'), checksSigB64 + '\n', { mode: 0o644 });

  console.log(JSON.stringify({
    ok: true,
    treeDir,
    filesHashed: files.length,
    symlinks: 0,
    keyId: sha256(pubPem.trim()).slice(0, 16),
    signatureFile: 'RELEASE-SIGNATURE.sig',
    checksumsFile: 'RELEASE-CHECKSUMS.sha256',
    checksumsSignatureFile: 'RELEASE-CHECKSUMS.sig',
  }, null, 2));
} else if (cmd === 'verify') {
  const treeDir = path.resolve(getArg('--tree'));
  const pubPath = path.resolve(getArg('--pub'));
  if (!treeDir || !fs.existsSync(treeDir)) { console.error('ERROR: valid --tree is required'); process.exit(1); }
  if (!pubPath || !fs.existsSync(pubPath)) { console.error('ERROR: valid --pub is required'); process.exit(1); }

  const { symlinks } = listFilesSorted(treeDir);
  if (symlinks.length > 0) { console.error(`ERROR: Tree contains ${symlinks.length} symlink(s)`); process.exit(1); }

  const pubKey = crypto.createPublicKey(fs.readFileSync(pubPath, 'utf8'));
  const biBytes = fs.readFileSync(path.join(treeDir, 'BUILD-INFO.json'));
  const biSig = Buffer.from(fs.readFileSync(path.join(treeDir, 'RELEASE-SIGNATURE.sig'), 'utf8').trim(), 'base64');
  if (!crypto.verify(null, biBytes, pubKey, biSig)) {
    console.error('ERROR: RELEASE-SIGNATURE.sig verification FAILED');
    process.exit(1);
  }

  const csBytes = fs.readFileSync(path.join(treeDir, 'RELEASE-CHECKSUMS.sha256'));
  const csSig = Buffer.from(fs.readFileSync(path.join(treeDir, 'RELEASE-CHECKSUMS.sig'), 'utf8').trim(), 'base64');
  if (!crypto.verify(null, csBytes, pubKey, csSig)) {
    console.error('ERROR: RELEASE-CHECKSUMS.sig verification FAILED');
    process.exit(1);
  }

  const lines = csBytes.toString('utf8').trim().split('\n').filter(Boolean);
  for (const line of lines) {
    const m = /^([a-f0-9]{64})\s\s(.+)$/.exec(line);
    if (!m) { console.error(`ERROR: Malformed checksum line: ${line}`); process.exit(1); }
    const actual = sha256(fs.readFileSync(path.join(treeDir, m[2])));
    if (actual !== m[1]) {
      console.error(`ERROR: Checksum mismatch for ${m[2]}`);
      process.exit(1);
    }
  }
  console.log(JSON.stringify({ ok: true, treeDir, filesVerified: lines.length, signaturesValid: true }, null, 2));
} else {
  console.error('Usage: sign-production-release.mjs <keygen|sign|verify> ...');
  process.exit(1);
}
