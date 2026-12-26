import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { parseSqlStatements } from '../src/database/sql-parser.js';
import { resolveConfinedPath } from '../src/utilities/fs-safe.js';
import { redactSecrets } from '../src/core/logger.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from '../src/auth/password.js';
import {
  generateEd25519KeyPair,
  signManifestBytes,
  verifySignatureWithKey,
} from '../src/updater/crypto.js';
import { evaluateManifestCompatibility, type UpdateManifest } from '../src/updater/manifest.js';
import { validateArchiveEntryName } from '../src/updater/zip-validator.js';

test('SQL parser respects quoted semicolons, comments, and custom delimiters', () => {
  const sql = `
    -- comment with; semicolon
    CREATE TABLE t1 (id INT, note VARCHAR(50) DEFAULT 'a;b');
    /* block comment; inside */
    INSERT INTO t1 VALUES (1, 'hello; world''s test'); # hash comment;
  `;
  const stmts = parseSqlStatements(sql);
  assert.equal(stmts.length, 2);
  assert.match(stmts[0]!, /DEFAULT 'a;b'/);
  assert.match(stmts[1]!, /hello; world''s test/);

  const custom = parseSqlStatements('SELECT 1 $$ SELECT 2 $$', '$$');
  assert.deepEqual(custom, ['SELECT 1', 'SELECT 2']);
});

test('Path confinement blocks traversal, absolute paths, and null bytes', () => {
  const base = path.join(os.tmpdir(), 'bh-safe-base');
  const ok = resolveConfinedPath(base, 'release/index.js');
  assert.ok(ok.startsWith(base + path.sep));
  assert.throws(() => resolveConfinedPath(base, '../escape.txt'));
  assert.throws(() => resolveConfinedPath(base, '/etc/passwd'));
  assert.throws(() => resolveConfinedPath(base, 'bad\0name'));
});

test('Secret redaction masks passwords, tokens, and private keys recursively', () => {
  const input = {
    user: 'admin',
    db_password: 'super-secret-value',
    nested: {
      sessionToken: 'abc123',
      keyMaterial: '-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----',
    },
  };
  const redacted = redactSecrets(input) as Record<string, unknown>;
  assert.equal(redacted.user, 'admin');
  assert.equal(redacted.db_password, '[REDACTED]');
  const nested = redacted.nested as Record<string, unknown>;
  assert.equal(nested.sessionToken, '[REDACTED]');
  assert.equal(nested.keyMaterial, '[REDACTED_PRIVATE_KEY]');
});

test('scrypt password hashing verifies valid passwords and enforces complexity', async () => {
  assert.equal(validatePasswordStrength('short').valid, false);
  assert.equal(validatePasswordStrength('alllowercase123').valid, false);
  assert.equal(validatePasswordStrength('StrongPass123!').valid, true);

  const hash = await hashPassword('StrongPass123!');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(await verifyPassword('StrongPass123!', hash), true);
  assert.equal(await verifyPassword('WrongPass123!', hash), false);
});

test('Ed25519 manifest signing and verification rejects tampering', () => {
  const pair = generateEd25519KeyPair();
  const payload = Buffer.from('{"product":"baskethunt-cms","version":"1.0.1"}', 'utf8');
  const sig = signManifestBytes(payload, pair.privateKeyPem);
  assert.equal(verifySignatureWithKey(payload, sig, pair.publicKeyPem), true);
  const tampered = Buffer.from('{"product":"baskethunt-cms","version":"9.9.9"}', 'utf8');
  assert.equal(verifySignatureWithKey(tampered, sig, pair.publicKeyPem), false);
});

test('Archive path validator blocks traversal, absolute paths, and protected files', () => {
  assert.equal(validateArchiveEntryName('release/views/dashboard/index.njk'), 'release/views/dashboard/index.njk');
  assert.throws(() => validateArchiveEntryName('../evil.sh'));
  assert.throws(() => validateArchiveEntryName('/etc/passwd'));
  assert.throws(() => validateArchiveEntryName('C:\\Windows\\win.ini'));
  assert.throws(() => validateArchiveEntryName('release/.env'));
  assert.throws(() => validateArchiveEntryName('release/private/config/app.json'));
  assert.throws(() => validateArchiveEntryName('unexpected/file.js'));
  assert.throws(() => validateArchiveEntryName('release/bad.pem'));
});

test('Manifest compatibility checks product, version range, downgrade, and duplicates', () => {
  const baseManifest: UpdateManifest = {
    formatVersion: 1,
    product: 'baskethunt-cms',
    packageType: 'core-update',
    version: '1.0.1',
    minimumVersion: '1.0.0',
    maximumVersion: '1.0.0',
    minimumNodeVersion: '20.0.0',
    supportedDrivers: ['mariadb', 'sqlite'],
    requiresBackup: true,
    requiresRestart: true,
    hasMigrations: true,
    releaseDate: '2026-12-26',
    description: 'Test update',
    checksumsSha256: 'a'.repeat(64),
    rollbackSupported: true,
  };

  assert.equal(
    evaluateManifestCompatibility({
      manifest: baseManifest,
      currentVersion: '1.0.0',
      nodeVersion: 'v22.24.0',
      dbDriver: 'mariadb',
    }).compatible,
    true
  );

  // Wrong product
  assert.equal(
    evaluateManifestCompatibility({
      manifest: { ...baseManifest, product: 'other-cms' },
      currentVersion: '1.0.0',
      nodeVersion: 'v22.24.0',
      dbDriver: 'sqlite',
    }).compatible,
    false
  );

  // Duplicate
  assert.equal(
    evaluateManifestCompatibility({
      manifest: baseManifest,
      currentVersion: '1.0.1',
      nodeVersion: 'v22.24.0',
      dbDriver: 'sqlite',
    }).compatible,
    false
  );

  // Downgrade
  assert.equal(
    evaluateManifestCompatibility({
      manifest: baseManifest,
      currentVersion: '1.2.0',
      nodeVersion: 'v22.24.0',
      dbDriver: 'sqlite',
    }).compatible,
    false
  );
});
