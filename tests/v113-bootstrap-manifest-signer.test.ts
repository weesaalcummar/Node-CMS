import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SIGN_SCRIPT = path.resolve(process.cwd(), 'tools/sign-bootstrap-manifest.mjs');
const BUILD_SCRIPT = path.resolve(process.cwd(), 'tools/build-bootstrap-installer.mjs');

test('v1.1.13 bootstrap signer generates schema v1 manifest, verifies Ed25519 signature, and detects tampering', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v113-bs-'));
  try {
    const keyDir = path.join(tmpDir, 'keys');
    const treeDir = path.join(tmpDir, 'tree');
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(keyDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const privPath = path.join(keyDir, 'bootstrap.priv.pem');
    const pubPath = path.join(keyDir, 'bootstrap.pub.pem');
    fs.writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    fs.writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });

    fs.writeFileSync(path.join(treeDir, 'app.cjs'), '// stub runtime\n');
    const archivePath = path.join(outDir, 'BasketHunt-CMS-v1.1.13-linux-x64.tar.gz');
    fs.writeFileSync(archivePath, Buffer.from('fake-tar-gz-bytes-for-signing-test'));

    const resRaw = execFileSync(process.execPath, [
      SIGN_SCRIPT,
      '--tree', treeDir,
      '--archive', archivePath,
      '--version', '1.1.13',
      '--commit', 'a'.repeat(40),
      '--key', privPath,
      '--out-dir', outDir,
      '--repo', 'weesaalcummar/Node-CMS',
    ], { encoding: 'utf8' });
    const res = JSON.parse(resRaw);
    assert.equal(res.ok, true);
    assert.equal(res.signatureVerified, true);

    const manifestBytes = fs.readFileSync(path.join(outDir, 'bootstrap-manifest.json'));
    const sigBuf = Buffer.from(fs.readFileSync(path.join(outDir, 'bootstrap-manifest.json.sig'), 'utf8').trim(), 'base64');
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.product, 'baskethunt-cms');
    assert.equal(manifest.channel, 'stable');
    assert.equal(manifest.version, '1.1.13');
    assert.equal(manifest.os, 'linux');
    assert.equal(manifest.arch, 'x64');
    assert.equal(manifest.entryPoint, 'app.cjs');
    assert.equal(manifest.archiveUrl, 'https://github.com/weesaalcummar/Node-CMS/releases/download/v1.1.13/BasketHunt-CMS-v1.1.13-linux-x64.tar.gz');
    assert.equal(manifest.extractedFileCount, 1);

    // Valid signature passes
    assert.equal(crypto.verify(null, manifestBytes, publicKey, sigBuf), true);

    // Tampered manifest fails
    const tampered = Buffer.from(manifestBytes.toString('utf8').replace('1.1.13', '9.9.9'));
    assert.equal(crypto.verify(null, tampered, publicKey, sigBuf), false);

    // Wrong key fails
    const { publicKey: wrongPub } = crypto.generateKeyPairSync('ed25519');
    assert.equal(crypto.verify(null, manifestBytes, wrongPub, sigBuf), false);

    // Built installer embeds public key only (no private key, zero non-builtin requires)
    const builtApp = path.join(outDir, 'app.cjs');
    const buildRaw = execFileSync(process.execPath, [BUILD_SCRIPT, '--pub', pubPath, '--out', builtApp], { encoding: 'utf8' });
    const buildInfo = JSON.parse(buildRaw);
    assert.equal(buildInfo.ok, true);
    assert.equal(buildInfo.publicKeyConfigured, true);
    assert.equal(buildInfo.publicKeyId, manifest.signingKeyId);
    const builtSrc = fs.readFileSync(builtApp, 'utf8');
    assert.doesNotMatch(builtSrc, /BEGIN [A-Z ]*PRIVATE KEY/i);
    assert.match(builtSrc, /releases\/latest\/download\/bootstrap-manifest\.json/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
