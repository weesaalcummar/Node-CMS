import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claimOrVerifyInstallSession,
  clearInstallOwnershipArtifacts,
  getInstallSessionPath,
  isValidInstallOwnershipSession,
} from '../src/installer/ownership.js';
import { createAppPaths } from '../src/core/paths.js';

function makeTempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v114-own-'));
  const paths = createAppPaths({ appRoot: dir });
  return { dir, paths };
}

test('claimOrVerifyInstallSession atomically locks first visitor and rejects others', () => {
  const { dir, paths } = makeTempPaths();
  try {
    const secret = 'test-secret-key-for-v114-session-lock-0123456789';

    // First visitor claims automatically
    const first = claimOrVerifyInstallSession(paths, secret);
    assert.equal(first.allowed, true);
    assert.equal(first.claimedNow, true);
    assert.ok(first.cookieValue && first.cookieValue.includes('.'));
    assert.equal(fs.existsSync(getInstallSessionPath(paths)), true);

    // Same owner refreshing with valid cookie stays allowed
    const refresh = claimOrVerifyInstallSession(paths, secret, first.cookieValue);
    assert.equal(refresh.allowed, true);
    assert.equal(refresh.claimedNow, false);
    assert.equal(isValidInstallOwnershipSession(paths, secret, first.cookieValue), true);

    // Second visitor without cookie is rejected
    const second = claimOrVerifyInstallSession(paths, secret);
    assert.equal(second.allowed, false);
    assert.equal(second.cookieValue, undefined);

    // Forged cookie is rejected
    const forged = claimOrVerifyInstallSession(paths, secret, 'deadbeef.0000000000');
    assert.equal(forged.allowed, false);

    // Expired lock can be reclaimed cleanly
    const sessionFile = getInstallSessionPath(paths);
    const data = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    data.expiresAt = Date.now() - 1000;
    fs.writeFileSync(sessionFile, JSON.stringify(data));

    const reclaimed = claimOrVerifyInstallSession(paths, secret);
    assert.equal(reclaimed.allowed, true);
    assert.equal(reclaimed.claimedNow, true);
    assert.equal(isValidInstallOwnershipSession(paths, secret, first.cookieValue), false);

    // Cleanup removes lock artifact permanently
    clearInstallOwnershipArtifacts(paths);
    assert.equal(fs.existsSync(sessionFile), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wizard template has no manual 64-char token UI or Verify Ownership button', () => {
  const wizard = fs.readFileSync(path.join(process.cwd(), 'views', 'installer', 'wizard.njk'), 'utf8');
  assert.equal(wizard.includes('install_token'), false);
  assert.equal(wizard.includes('Verify Ownership'), false);
  assert.equal(wizard.includes('verifyOwnership'), false);
  assert.equal(wizard.includes('64-character'), false);
});

test('bootstrap template initializes log/stderr.log without truncation and supports forceClose', () => {
  const tpl = fs.readFileSync(path.join(process.cwd(), 'tools', 'bootstrap-installer', 'template.cjs'), 'utf8');
  assert.equal(tpl.includes('ensureStderrLogEarly'), true);
  assert.equal(tpl.includes("openSync(STDERR_LOG, 'a'"), true);
  assert.equal(tpl.includes('closeAllConnections'), true);
  assert.equal(tpl.includes('statusServer.forceClose()'), true);
});
