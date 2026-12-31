import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { hashPassword, verifyDummyPassword, verifyPassword } from '../src/auth/password.js';
import { LoginRateLimiter } from '../src/auth/rate-limiter.js';
import { SessionService } from '../src/auth/session.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { LOGIN_MAX_ATTEMPTS } from '../src/core/constants.js';
import { SecretsVaultService } from '../src/enterprise/crypto-vault.js';

test('Phase 6.2: SecretsVaultService caches derived key safely and re-derives on BH_VAULT_KEY change', () => {
  const prevKey = process.env.BH_VAULT_KEY;
  try {
    process.env.BH_VAULT_KEY = 'vault-key-material-alpha-0001';
    const vault = new SecretsVaultService(() => { throw new Error('unused'); }, () => 'fallback-secret-00000000');
    const enc1 = vault.encrypt('sensitive-totp-secret-A');

    // Warm decrypt should be sub-millisecond (no repeated scryptSync event-loop freeze)
    const t0 = performance.now();
    const dec1 = vault.decrypt(enc1);
    const warmMs = performance.now() - t0;
    assert.equal(dec1, 'sensitive-totp-secret-A');
    assert.ok(warmMs < 10, `Expected cached vault key decrypt < 10ms, got ${warmMs.toFixed(2)}ms`);

    // Rotating BH_VAULT_KEY must invalidate the cached derived key immediately
    process.env.BH_VAULT_KEY = 'vault-key-material-beta-0002';
    assert.throws(() => vault.decrypt(enc1), 'Expected decrypt with rotated key to fail');
    const enc2 = vault.encrypt('sensitive-totp-secret-B');
    assert.equal(vault.decrypt(enc2), 'sensitive-totp-secret-B');
  } finally {
    if (prevKey === undefined) delete process.env.BH_VAULT_KEY;
    else process.env.BH_VAULT_KEY = prevKey;
  }
});

test('Phase 6.2: verifyDummyPassword preserves scrypt work factor and always returns false', async () => {
  const realHash = await hashPassword('RealAdminPass!2026');
  const tReal = performance.now();
  const ok = await verifyPassword('WrongPass!9999', realHash);
  const realMs = performance.now() - tReal;
  assert.equal(ok, false);

  const tDummy = performance.now();
  const dummyOk = await verifyDummyPassword('WrongPass!9999');
  const dummyMs = performance.now() - tDummy;
  assert.equal(dummyOk, false);
  // Dummy verification must execute full scrypt work (never short-circuit in < 2ms)
  assert.ok(dummyMs >= Math.min(2, realMs * 0.25), `Dummy verify returned too fast: ${dummyMs.toFixed(2)}ms vs real ${realMs.toFixed(2)}ms`);
});

test('Phase 6.2: split LoginRateLimiter enforces per-email and per-IP lockouts without cross-user false combines', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p62-rl-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: path.join(workDir, 'rl.sqlite') });
  try {
    const mig = new MigrationEngine(db, path.join(workDir, 'locks'));
    await mig.runUp(ALL_CMS_MIGRATIONS);
    const limiter = new LoginRateLimiter(() => db);

    // 3 failures for alice from IP A, and 2 failures for bob from IP B
    for (let i = 0; i < 3; i++) await limiter.record('alice@example.test', '198.51.100.1', false);
    for (let i = 0; i < 2; i++) await limiter.record('bob@example.test', '198.51.100.2', false);

    // alice from IP B has 3 email failures and 2 IP failures -> neither >= 5 -> must NOT falsely lock out!
    const combinedCheck = await limiter.check('alice@example.test', '198.51.100.2');
    assert.equal(combinedCheck.allowed, true);

    // 2 more failures for alice -> 5 email failures -> MUST lock out!
    await limiter.record('alice@example.test', '198.51.100.3', false);
    await limiter.record('alice@example.test', '198.51.100.4', false);
    const aliceLocked = await limiter.check('alice@example.test', '198.51.100.9');
    assert.equal(aliceLocked.allowed, false);
    assert.ok(aliceLocked.retryAfterSec > 0);

    // Fill IP 203.0.113.50 with LOGIN_MAX_ATTEMPTS failures across different emails -> MUST lock out IP!
    for (let i = 0; i < LOGIN_MAX_ATTEMPTS; i++) {
      await limiter.record(`spray${i}@example.test`, '203.0.113.50', false);
    }
    const ipLocked = await limiter.check('fresh@example.test', '203.0.113.50');
    assert.equal(ipLocked.allowed, false);

    // Successful login clears only matching email+ip failures
    await limiter.record('alice@example.test', '198.51.100.1', true);
    const sessSvc = new SessionService(() => db);
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, mfa_enabled, created_at, updated_at)
       VALUES ('Test Admin', 'meta@example.test', ?, 'super_admin', 'active', 1, ?, ?)`,
      [crypto.randomBytes(16).toString('hex'), now, now]
    );
    const adminRow = (await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = 'meta@example.test'`)).rows[0]!;
    const created = await sessSvc.create({ adminId: Number(adminRow.id), ipAddress: '127.0.0.1', userAgent: 'p62-test' });
    const validated = await sessSvc.validate(created.rawToken);
    assert.ok(validated);
    assert.equal(validated.adminMetaLoaded, true);
    assert.equal(validated.mfaEnabled, true);
  } finally {
    await db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
