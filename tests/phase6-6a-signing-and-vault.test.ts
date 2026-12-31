import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { SecretsVaultService, resolveVaultKeyInfo } from '../src/enterprise/crypto-vault.js';
import { verifyManifestSignature, parseAndValidateEd25519PublicKey } from '../src/updater/crypto.js';

const SIGN_TOOL = path.resolve(process.cwd(), 'tools', 'sign-production-release.mjs');

test('AUD-01: sign-production-release.mjs refuses repo-internal keygen, signs, verifies, and detects tampering', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p66a-sign-'));
  const keyDir = path.join(tmpRoot, 'keys');
  const treeDir = path.join(tmpRoot, 'tree');
  try {
    // 1. Refuse generating private key inside git repo
    assert.throws(() => {
      execFileSync(process.execPath, [SIGN_TOOL, 'keygen', '--out-dir', path.join(process.cwd(), 'tmp-bad-key')], { stdio: 'pipe' });
    });

    // 2. Generate temporary isolated keypair outside repo
    const kg = JSON.parse(execFileSync(process.execPath, [SIGN_TOOL, 'keygen', '--out-dir', keyDir], { encoding: 'utf8' }));
    assert.equal(kg.ok, true);
    const privPath = path.join(keyDir, 'release-signing.priv.pem');
    const pubPath = path.join(keyDir, 'release-signing.pub.pem');
    assert.equal(fs.statSync(privPath).mode & 0o777, 0o600);

    // 3. Build minimal tree with BUILD-INFO.json and runtime file
    fs.mkdirSync(path.join(treeDir, 'log'), { recursive: true });
    fs.writeFileSync(path.join(treeDir, 'BUILD-INFO.json'), JSON.stringify({ version: '1.1.9', commitSha: 'a'.repeat(40) }) + '\n');
    fs.writeFileSync(path.join(treeDir, 'VERSION'), '1.1.9\n');
    fs.writeFileSync(path.join(treeDir, 'log', 'stderr.log'), '');

    // 4. Sign & verify
    const signed = JSON.parse(execFileSync(process.execPath, [SIGN_TOOL, 'sign', '--tree', treeDir, '--key', privPath], { encoding: 'utf8' }));
    assert.equal(signed.ok, true);
    assert.equal(signed.symlinks, 0);
    const verified = JSON.parse(execFileSync(process.execPath, [SIGN_TOOL, 'verify', '--tree', treeDir, '--pub', pubPath], { encoding: 'utf8' }));
    assert.equal(verified.ok, true);
    assert.equal(verified.signaturesValid, true);

    // 5. Verify compatibility with installed CMS verifyManifestSignature()
    const pubPem = fs.readFileSync(pubPath, 'utf8');
    const parsed = parseAndValidateEd25519PublicKey(pubPem);
    const res = verifyManifestSignature(
      fs.readFileSync(path.join(treeDir, 'BUILD-INFO.json')),
      fs.readFileSync(path.join(treeDir, 'RELEASE-SIGNATURE.sig'), 'utf8'),
      [{ pem: parsed.canonicalPem, source: 'production-file', keyId: parsed.keyId }]
    );
    assert.equal(res.valid, true);

    // 6. Wrong key rejected by verifyManifestSignature()
    const wrong = crypto.generateKeyPairSync('ed25519');
    const wp = parseAndValidateEd25519PublicKey(wrong.publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const badRes = verifyManifestSignature(
      fs.readFileSync(path.join(treeDir, 'BUILD-INFO.json')),
      fs.readFileSync(path.join(treeDir, 'RELEASE-SIGNATURE.sig'), 'utf8'),
      [{ pem: wp.canonicalPem, source: 'production-file', keyId: wp.keyId }]
    );
    assert.equal(badRes.valid, false);

    // 7. Tampered file fails verify
    fs.writeFileSync(path.join(treeDir, 'VERSION'), '9.9.9\n');
    assert.throws(() => {
      execFileSync(process.execPath, [SIGN_TOOL, 'verify', '--tree', treeDir, '--pub', pubPath], { stdio: 'pipe' });
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-03: dedicated vault.key migration preserves secrets across sessionSecret rotation & rejects malformed key', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p66a-vault-'));
  const cfgDir = path.join(tmpDir, 'config');
  const dbPath = path.join(tmpDir, 'vault.sqlite');
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  const prevEnv = process.env.BH_VAULT_KEY;
  delete process.env.BH_VAULT_KEY;

  try {
    await new MigrationEngine(db, path.join(tmpDir, 'state')).runUp(ALL_CMS_MIGRATIONS);

    let sessionSecret = 'legacy-session-secret-0123456789abcdef';
    const vault = new SecretsVaultService(() => db, () => sessionSecret, cfgDir);
    assert.equal(vault.getKeySource(), 'session_secret');

    // Store two legacy secrets encrypted with sessionSecret
    const id1 = await vault.store({ name: 'smtp.pass', value: 'SecretSmtp!1', actorEmail: 'admin@test' });
    const id2 = await vault.store({ name: 'oidc.secret', value: 'SecretOidc!2', actorEmail: 'admin@test' });

    // Migrate to dedicated private vault.key
    const mig = await vault.migrateToDedicatedVaultKey(cfgDir);
    assert.equal(mig.alreadyDedicated, false);
    assert.equal(mig.migratedCount, 2);
    assert.equal(fs.statSync(mig.keyPath).mode & 0o777, 0o600);
    assert.equal(vault.getKeySource(), 'file');

    // Rotate sessionSecret completely -> vault decryption MUST continue succeeding!
    sessionSecret = 'rotated-brand-new-session-secret-xyz987654';
    assert.equal(await vault.getPlaintextForService(id1), 'SecretSmtp!1');
    assert.equal(await vault.getPlaintextForService(id2), 'SecretOidc!2');

    // Idempotent second call never overwrites existing key
    const mig2 = await vault.migrateToDedicatedVaultKey(cfgDir);
    assert.equal(mig2.alreadyDedicated, true);

    // BH_VAULT_KEY overrides file
    process.env.BH_VAULT_KEY = 'override-env-vault-key-0123456789';
    assert.equal(resolveVaultKeyInfo(cfgDir, () => sessionSecret).source, 'env');
    delete process.env.BH_VAULT_KEY;

    // Malformed vault.key fails safely instead of regenerating
    fs.writeFileSync(mig.keyPath, 'short', { mode: 0o600 });
    assert.throws(() => resolveVaultKeyInfo(cfgDir, () => sessionSecret), /malformed/i);
  } finally {
    if (prevEnv === undefined) delete process.env.BH_VAULT_KEY;
    else process.env.BH_VAULT_KEY = prevEnv;
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
