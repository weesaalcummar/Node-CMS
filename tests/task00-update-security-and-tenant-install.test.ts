import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import {
  generateEd25519KeyPair,
  loadTrustedPublicKeys,
  parseAndValidateEd25519PublicKey,
} from '../src/updater/crypto.js';
import { buildSignedUpdatePackage } from '../tools/update-builder.js';
import { computeTotpAtCounter } from '../src/auth/totp.js';
import { hashPassword } from '../src/auth/password.js';

function parseCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  const out: Record<string, string> = {};
  for (const item of list) {
    const first = item.split(';')[0];
    if (!first) continue;
    const idx = first.indexOf('=');
    if (idx > 0) {
      out[first.slice(0, idx).trim()] = decodeURIComponent(first.slice(idx + 1).trim());
    }
  }
  return out;
}

function cookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

function extractCsrfFromHtml(html: string): string {
  const m =
    html.match(/name="csrf-token" content="([^"]+)"/) ||
    html.match(/name="_csrf" value="([^"]+)"/);
  return m?.[1] || '';
}

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTemplateDirs(destRoot: string): void {
  fs.cpSync(path.join(process.cwd(), 'views'), path.join(destRoot, 'views'), { recursive: true });
  fs.cpSync(path.join(process.cwd(), 'public'), path.join(destRoot, 'public'), { recursive: true });
}

test('Update Security: Ed25519 key validation, dashboard management, rotation, revocation, MFA, persistence, and package verification', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const prevNodeEnv = process.env.NODE_ENV;
  const appRoot = createTempDir('bh-task00-sec-');
  copyTemplateDirs(appRoot);

  const keyPair1 = generateEd25519KeyPair();
  const keyPair2 = generateEd25519KeyPair();
  const { publicKey: rsaPubPem } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  try {
    // 1. Unit validation checks: private key rejection, malformed key rejection, non-Ed25519 rejection
    assert.throws(() => parseAndValidateEd25519PublicKey(keyPair1.privateKeyPem), /Private keys are strictly rejected/i);
    assert.throws(() => parseAndValidateEd25519PublicKey('not-a-valid-key'), /Malformed public key/i);
    assert.throws(() => parseAndValidateEd25519PublicKey(rsaPubPem), /Unsupported key algorithm/i);

    const parsed1 = parseAndValidateEd25519PublicKey(keyPair1.publicKeyPem);
    assert.equal(parsed1.algorithm, 'Ed25519');
    assert.equal(parsed1.keyId, keyPair1.keyId);

    // 2. Boot fresh app & install without update key (missing trusted key behavior)
    let instance = await createCmsApp({ appRoot, consoleLogging: false, skipAutoReload: true });
    let app = instance.app;
    let ctx = instance.ctx;

    const installPage = await app.inject({ method: 'GET', url: '/install' });
    assert.equal(installPage.statusCode, 200);
    const installCookies = parseCookies(installPage.headers['set-cookie']);
    const installCsrf = extractCsrfFromHtml(installPage.body);

    const installRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: { cookie: cookieHeader(installCookies), 'x-csrf-token': installCsrf },
      payload: {
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'Acme CMS',
        site_url: 'http://localhost:3000',
        timezone: 'UTC',
        language: 'en',
        org_name: 'Acme Global',
        org_slug: 'acme-global',
        org_email: 'ops@acme-global.example',
        org_country: 'United States',
        org_timezone: 'UTC',
        operating_mode: 'single_tenant',
        admin_name: 'Super Owner',
        admin_email: 'owner@acme-global.example',
        admin_password: 'OwnerPassword123!',
        admin_password_confirm: 'OwnerPassword123!',
        update_key_skip: true,
      },
    });
    assert.equal(installRes.statusCode, 200);

    // Login as Super Admin
    const loginGet = await app.inject({ method: 'GET', url: '/login' });
    const loginCookies = parseCookies(loginGet.headers['set-cookie']);
    const loginCsrf = extractCsrfFromHtml(loginGet.body);
    const loginPost = await app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: cookieHeader(loginCookies) },
      payload: {
        _csrf: loginCsrf,
        email: 'owner@acme-global.example',
        password: 'OwnerPassword123!',
      },
    });
    assert.equal(loginPost.statusCode, 302);
    const authCookies = { ...loginCookies, ...parseCookies(loginPost.headers['set-cookie']) };

    // 3. v1.1.17 pre-trusts the official BasketHunt Ed25519 key out of the box (no manual setup warning)
    process.env.NODE_ENV = 'production';
    const updatesPageNoKey = await app.inject({
      method: 'GET',
      url: '/super-admin/updates',
      headers: { cookie: cookieHeader(authCookies) },
    });
    assert.equal(updatesPageNoKey.statusCode, 200);
    assert.match(updatesPageNoKey.body, /Official update signature verification is active/);

    // Build a signed package with untrusted keyPair1 and verify it is REJECTED
    const srcRelDir = createTempDir('bh-rel-src-');
    fs.mkdirSync(path.join(srcRelDir, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(srcRelDir, 'src', 'core', 'constants.js'), `export const CMS_VERSION = '1.0.1';\n`);
    const signedZip1 = path.join(appRoot, 'pkg-1.0.1.zip');
    await buildSignedUpdatePackage({
      version: '1.0.1',
      minimumVersion: '1.0.0',
      maximumVersion: '1.0.9',
      description: 'Test update 1.0.1',
      releaseDir: srcRelDir,
      outputZip: signedZip1,
      privateKeyPem: keyPair1.privateKeyPem,
    });

    await assert.rejects(
      () => ctx.updateEngine.inspectAndStagePackage(signedZip1, 'pkg-1.0.1.zip'),
      /Signature verification failed|No trusted Ed25519 public key configured/i
    );

    // Also verify dev key is rejected in production mode
    const devKeysOnly = loadTrustedPublicKeys(process.cwd());
    assert.equal(devKeysOnly.some((k) => k.source === 'development'), false);

    // 4. Open Update Security settings and validate + add keyPair1
    const secPage = await app.inject({
      method: 'GET',
      url: '/super-admin/settings/update-security',
      headers: { cookie: cookieHeader(authCookies) },
    });
    assert.equal(secPage.statusCode, 200);
    const secCsrf = extractCsrfFromHtml(secPage.body);

    // Reject private key via HTTP endpoint
    const validatePriv = await app.inject({
      method: 'POST',
      url: '/super-admin/settings/update-security/validate',
      headers: {
        cookie: cookieHeader(authCookies),
        'x-csrf-token': secCsrf,
        accept: 'application/json',
      },
      payload: { _csrf: secCsrf, public_key: keyPair1.privateKeyPem },
    });
    assert.equal(validatePriv.statusCode, 400);
    assert.match(validatePriv.json().error, /Private keys are strictly rejected/i);

    // Validate valid Ed25519 public key
    const validatePub = await app.inject({
      method: 'POST',
      url: '/super-admin/settings/update-security/validate',
      headers: {
        cookie: cookieHeader(authCookies),
        'x-csrf-token': secCsrf,
        accept: 'application/json',
      },
      payload: { _csrf: secCsrf, public_key: keyPair1.publicKeyPem },
    });
    assert.equal(validatePub.statusCode, 200);
    assert.equal(validatePub.json().keyId, keyPair1.keyId);

    // Reject wrong password on save
    const badPwdSave = await app.inject({
      method: 'POST',
      url: '/super-admin/settings/update-security/keys',
      headers: {
        cookie: cookieHeader(authCookies),
        accept: 'application/json',
      },
      payload: {
        _csrf: secCsrf,
        key_name: 'Primary Key 1',
        public_key: keyPair1.publicKeyPem,
        confirm_trust: 'yes',
        confirm_password: 'WrongPassword!',
      },
    });
    assert.equal(badPwdSave.statusCode, 403);

    // Save & Activate valid key
    const goodSave = await app.inject({
      method: 'POST',
      url: '/super-admin/settings/update-security/keys',
      headers: {
        cookie: cookieHeader(authCookies),
        accept: 'application/json',
      },
      payload: {
        _csrf: secCsrf,
        key_name: 'Primary Key 1',
        description: 'Release signing key',
        public_key: keyPair1.publicKeyPem,
        confirm_trust: 'yes',
        confirm_password: 'OwnerPassword123!',
      },
    });
    assert.equal(goodSave.statusCode, 200);
    assert.equal(goodSave.json().key.keyId, keyPair1.keyId);

    // Duplicate key detection
    const dupSave = await app.inject({
      method: 'POST',
      url: '/super-admin/settings/update-security/keys',
      headers: {
        cookie: cookieHeader(authCookies),
        accept: 'application/json',
      },
      payload: {
        _csrf: secCsrf,
        key_name: 'Duplicate Key 1',
        public_key: keyPair1.publicKeyPem,
        confirm_trust: 'yes',
        confirm_password: 'OwnerPassword123!',
      },
    });
    assert.equal(dupSave.statusCode, 409);

    // Update Center now shows active verification!
    const updatesPageActive = await app.inject({
      method: 'GET',
      url: '/super-admin/updates',
      headers: { cookie: cookieHeader(authCookies) },
    });
    assert.match(updatesPageActive.body, /Official update signature verification is active/);

    // Signed update package with keyPair1 is now ACCEPTED!
    const staged = await ctx.updateEngine.inspectAndStagePackage(signedZip1, 'pkg-1.0.1.zip');
    assert.equal(staged.signature.valid, true);
    assert.equal(staged.signature.keyId, keyPair1.keyId);

    // Package signed by untrusted keyPair2 is REJECTED
    const untrustedZip = path.join(appRoot, 'untrusted.zip');
    await buildSignedUpdatePackage({
      version: '1.0.2',
      minimumVersion: '1.0.0',
      maximumVersion: '1.0.9',
      description: 'Untrusted',
      releaseDir: srcRelDir,
      outputZip: untrustedZip,
      privateKeyPem: keyPair2.privateKeyPem,
    });
    await assert.rejects(
      () => ctx.updateEngine.inspectAndStagePackage(untrustedZip, 'untrusted.zip'),
      /Signature verification failed/i
    );

    // 5. Key persistence across application restart
    await app.close();
    instance = await createCmsApp({ appRoot, consoleLogging: false, skipAutoReload: true });
    app = instance.app;
    ctx = instance.ctx;
    assert.equal(ctx.updateTrustStore.getStatusSummary().activeCount, 2); // 1 embedded official key + 1 dashboard key

    // 6. Unauthorized non-super-admin rejection
    const db = ctx.dbManager.get();
    const tenantHash = await hashPassword('TenantPass123!');
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
      ['Tenant Admin', 'tadmin@acme-global.example', tenantHash, now, now]
    );
    const tLoginGet = await app.inject({ method: 'GET', url: '/login' });
    const tLoginCookies = parseCookies(tLoginGet.headers['set-cookie']);
    const tLoginCsrf = extractCsrfFromHtml(tLoginGet.body);
    const tLoginPost = await app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: cookieHeader(tLoginCookies) },
      payload: { _csrf: tLoginCsrf, email: 'tadmin@acme-global.example', password: 'TenantPass123!' },
    });
    const tAuthCookies = { ...tLoginCookies, ...parseCookies(tLoginPost.headers['set-cookie']) };
    const tForbidden = await app.inject({
      method: 'GET',
      url: '/super-admin/settings/update-security',
      headers: { cookie: cookieHeader(tAuthCookies) },
    });
    assert.equal(tForbidden.statusCode, 403);

    // 7. Re-login as Super Admin and test Key Rotation & Last-Key Revocation Protection & MFA
    const loginGet2 = await app.inject({ method: 'GET', url: '/login' });
    const loginCookies2 = parseCookies(loginGet2.headers['set-cookie']);
    const loginPost2 = await app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: cookieHeader(loginCookies2) },
      payload: {
        _csrf: extractCsrfFromHtml(loginGet2.body),
        email: 'owner@acme-global.example',
        password: 'OwnerPassword123!',
      },
    });
    const authCookies2 = { ...loginCookies2, ...parseCookies(loginPost2.headers['set-cookie']) };
    const secPage2 = await app.inject({
      method: 'GET',
      url: '/super-admin/settings/update-security',
      headers: { cookie: cookieHeader(authCookies2) },
    });
    const secCsrf2 = extractCsrfFromHtml(secPage2.body);

    // Embedded official key cannot be revoked via dashboard API
    const blockRevokeOfficial = await app.inject({
      method: 'POST',
      url: `/super-admin/settings/update-security/keys/b347a3fb2b502c2c/revoke`,
      headers: { cookie: cookieHeader(authCookies2), accept: 'application/json' },
      payload: { _csrf: secCsrf2, reason: 'Accidental', confirm_password: 'OwnerPassword123!' },
    });
    assert.ok([400, 404, 409].includes(blockRevokeOfficial.statusCode), `Expected official key revoke to be rejected, got ${blockRevokeOfficial.statusCode}`);

    // Rotate keyPair1 -> keyPair2 (revoking keyPair1)
    const rotateRes = await app.inject({
      method: 'POST',
      url: `/super-admin/settings/update-security/keys/${keyPair1.keyId}/rotate`,
      headers: { cookie: cookieHeader(authCookies2), accept: 'application/json' },
      payload: {
        _csrf: secCsrf2,
        new_key_name: 'Primary Key 2',
        new_public_key: keyPair2.publicKeyPem,
        revoke_old: 'yes',
        confirm_rotate: 'yes',
        confirm_password: 'OwnerPassword123!',
      },
    });
    assert.equal(rotateRes.statusCode, 200);
    assert.equal(rotateRes.json().newKey.keyId, keyPair2.keyId);
    assert.equal(rotateRes.json().oldKeyRevoked, true);

    // Now untrustedZip (signed by keyPair2) is ACCEPTED, and signedZip1 (keyPair1) is REJECTED!
    const staged2 = await ctx.updateEngine.inspectAndStagePackage(untrustedZip, 'pkg-1.0.2.zip');
    assert.equal(staged2.signature.keyId, keyPair2.keyId);
    await assert.rejects(
      () => ctx.updateEngine.inspectAndStagePackage(signedZip1, 'pkg-1.0.1.zip'),
      /Signature verification failed/i
    );

    // Enable MFA on Super Admin and verify MFA is enforced for recovery revoke
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const secretId = await ctx.vault.store({
      name: 'mfa_totp_test',
      value: totpSecret,
      scope: 'identity:mfa',
      providerTag: 'totp',
      actorEmail: 'owner@acme-global.example',
    });
    await db.query(
      `UPDATE ${db.table('administrators')} SET mfa_enabled = 1, mfa_secret_id = ? WHERE email = ?`,
      [secretId, 'owner@acme-global.example']
    );

    const missingMfa = await app.inject({
      method: 'POST',
      url: `/super-admin/settings/update-security/keys/${keyPair2.keyId}/recover-revoke`,
      headers: { cookie: cookieHeader(authCookies2), accept: 'application/json' },
      payload: {
        _csrf: secCsrf2,
        reason: 'Emergency test',
        confirm_phrase: 'REVOKE LAST KEY',
        confirm_password: 'OwnerPassword123!',
      },
    });
    assert.equal(missingMfa.statusCode, 403);
    assert.match(missingMfa.json().error, /MFA verification code is required/i);

    const validMfa = await app.inject({
      method: 'POST',
      url: `/super-admin/settings/update-security/keys/${keyPair2.keyId}/recover-revoke`,
      headers: { cookie: cookieHeader(authCookies2), accept: 'application/json' },
      payload: {
        _csrf: secCsrf2,
        reason: 'Emergency test',
        confirm_phrase: 'REVOKE LAST KEY',
        confirm_password: 'OwnerPassword123!',
        mfa_code: computeTotpAtCounter(totpSecret, Math.floor(Date.now() / 30000)),
      },
    });
    assert.equal(validMfa.statusCode, 200);
    assert.equal(ctx.updateTrustStore.getStatusSummary().activeCount, 1); // Official embedded key remains active

    await app.close();
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});

test('Initial Tenant Installation: custom org, slug validation, operating mode, owner assignment, and restart preservation', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const appRoot = createTempDir('bh-task00-inst-');
  copyTemplateDirs(appRoot);
  const keyPair = generateEd25519KeyPair();

  try {
    let instance = await createCmsApp({ appRoot, consoleLogging: false, skipAutoReload: true });
    let app = instance.app;

    const installPage = await app.inject({ method: 'GET', url: '/install' });
    assert.equal(installPage.statusCode, 200);
    assert.match(installPage.body, /Primary Organization Setup/);
    assert.match(installPage.body, /Configure Update Security/);

    const installCookies = parseCookies(installPage.headers['set-cookie']);
    const installCsrf = extractCsrfFromHtml(installPage.body);

    // 1. Reject reserved organization slug
    const badSlugRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: { cookie: cookieHeader(installCookies), 'x-csrf-token': installCsrf },
      payload: {
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'Horizon Portal',
        site_url: 'https://horizon.example.com',
        timezone: 'UTC',
        language: 'en',
        org_name: 'Admin Reserved',
        org_slug: 'admin',
        org_email: 'org@horizon.example.com',
        org_country: 'Canada',
        org_timezone: 'America/New_York',
        operating_mode: 'multi_tenant',
        admin_name: 'Horizon Owner',
        admin_email: 'founder@horizon.example.com',
        admin_password: 'HorizonPassword123!',
        admin_password_confirm: 'HorizonPassword123!',
      },
    });
    assert.equal(badSlugRes.statusCode, 400);
    assert.match(badSlugRes.json().error, /reserved/i);

    // 2. Execute valid Multi-Tenant installation with optional Update Security key
    const okRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: { cookie: cookieHeader(installCookies), 'x-csrf-token': installCsrf },
      payload: {
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'Horizon Portal',
        site_url: 'https://horizon.example.com',
        timezone: 'UTC',
        language: 'en',
        org_name: 'Horizon Media Group',
        org_slug: 'horizon-media',
        org_email: 'contact@horizonmedia.example',
        org_country: 'Canada',
        org_timezone: 'America/New_York',
        org_phone: '+1 416-555-0199',
        org_website_url: 'https://horizonmedia.example',
        org_currency: 'CAD',
        operating_mode: 'multi_tenant',
        admin_name: 'Horizon Owner',
        admin_email: 'founder@horizon.example.com',
        admin_password: 'HorizonPassword123!',
        admin_password_confirm: 'HorizonPassword123!',
        update_key_skip: false,
        update_key_name: 'Horizon Release Key',
        update_public_key: keyPair.publicKeyPem,
        update_key_confirm: true,
      },
    });
    assert.equal(okRes.statusCode, 200);
    const okJson = okRes.json();
    assert.equal(okJson.operatingMode, 'multi_tenant');
    assert.equal(okJson.updateSecurityConfigured, true);
    assert.ok(okJson.primaryTenantId.startsWith('tn_'));
    assert.notEqual(okJson.primaryTenantId, 'tn_primary_001');

    // Verify DB records: custom org persisted, NOT hardcoded defaults
    const db = instance.ctx.dbManager.get();
    const tenants = await db.query<{
      tenant_id: string;
      name: string;
      slug: string;
      contact_email: string;
      country: string;
      timezone: string;
      default_currency: string;
    }>(`SELECT * FROM ${db.table('tenants')}`);
    assert.equal(tenants.rows.length, 1);
    assert.equal(tenants.rows[0]?.name, 'Horizon Media Group');
    assert.equal(tenants.rows[0]?.slug, 'horizon-media');
    assert.equal(tenants.rows[0]?.contact_email, 'contact@horizonmedia.example');
    assert.equal(tenants.rows[0]?.country, 'Canada');
    assert.equal(tenants.rows[0]?.default_currency, 'CAD');

    // Add a second non-primary admin and restart: verify they are NOT auto-assigned to primary org
    const otherHash = await hashPassword('OtherAdmin123!');
    const now = new Date().toISOString();
    const otherIns = await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
      ['Other Admin', 'other@horizon.example.com', otherHash, now, now]
    );
    const otherId = otherIns.insertId;

    await app.close();
    instance = await createCmsApp({ appRoot, consoleLogging: false, skipAutoReload: true });
    app = instance.app;
    const dbAfter = instance.ctx.dbManager.get();

    const membershipsAfter = await dbAfter.query<{ admin_id: number }>(
      `SELECT admin_id FROM ${dbAfter.table('tenant_memberships')} WHERE tenant_id = ?`,
      [okJson.primaryTenantId]
    );
    assert.equal(membershipsAfter.rows.length, 1);
    assert.equal(membershipsAfter.rows.some((m) => m.admin_id === otherId), false);

    // Verify organization details are preserved across repeated restarts
    const tenantsAfter = await dbAfter.query<{ tenant_id: string; name: string; slug: string }>(
      `SELECT tenant_id, name, slug FROM ${dbAfter.table('tenants')}`
    );
    assert.equal(tenantsAfter.rows.length, 1);
    assert.equal(tenantsAfter.rows[0]?.name, 'Horizon Media Group');
    assert.equal(tenantsAfter.rows[0]?.slug, 'horizon-media');

    await app.close();
  } finally {
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});
