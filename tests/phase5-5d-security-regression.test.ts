import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { redactSecrets, CmsLogger } from '../src/core/logger.js';
import {
  generateSignedCsrfToken,
  isSameOriginRequest,
  resolveCookieOptions,
  resolveTrustProxyConfig,
  verifyCsrfToken,
  verifySignedCsrfToken,
} from '../src/middleware/security.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { seedEnterpriseBaseline } from '../src/enterprise/bootstrap.js';
import { hashPassword } from '../src/auth/password.js';
import { SessionService } from '../src/auth/session.js';
import { LoginRateLimiter } from '../src/auth/rate-limiter.js';
import { LOGIN_MAX_ATTEMPTS, PRODUCT_ID, SESSION_COOKIE_NAME } from '../src/core/constants.js';
import type { FastifyRequest } from 'fastify';

function makeMockReq(overrides: Partial<FastifyRequest> & { headers?: Record<string, string>; protocol?: string; ip?: string; socket?: { remoteAddress?: string } } = {}): FastifyRequest {
  return {
    headers: {},
    protocol: 'http',
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    ...overrides,
  } as unknown as FastifyRequest;
}

test('Phase 5.5D Defensive Security: pure security helper controls (CSRF, cookies, trustProxy, redaction)', () => {
  // 1. Trust proxy configuration
  assert.equal(resolveTrustProxyConfig(''), 'loopback');
  assert.equal(resolveTrustProxyConfig('loopback'), 'loopback');
  assert.equal(resolveTrustProxyConfig('false'), false);
  assert.equal(resolveTrustProxyConfig('0'), false);
  assert.equal(resolveTrustProxyConfig('true'), 'loopback');
  assert.deepEqual(resolveTrustProxyConfig('10.0.0.1, 10.0.0.2'), ['10.0.0.1', '10.0.0.2']);
  const hopFn = resolveTrustProxyConfig('2');
  assert.equal(typeof hopFn, 'function');
  if (typeof hopFn === 'function') {
    assert.equal(hopFn('10.0.0.1', 1), true);
    assert.equal(hopFn('10.0.0.2', 2), true);
    assert.equal(hopFn('10.0.0.3', 3), false);
  }

  // 2. Secure cookie configuration
  const prevNodeEnv = process.env.NODE_ENV;
  const prevCookieSecure = process.env.COOKIE_SECURE;
  const prevSameSite = process.env.COOKIE_SAMESITE;
  try {
    delete process.env.COOKIE_SECURE;
    delete process.env.COOKIE_SAMESITE;
    process.env.NODE_ENV = 'production';
    const httpsOpts = resolveCookieOptions(makeMockReq({ headers: { 'x-forwarded-proto': 'https' } }), 3600, true);
    assert.equal(httpsOpts.httpOnly, true);
    assert.equal(httpsOpts.secure, true);
    assert.equal(httpsOpts.sameSite, 'lax');
    assert.equal(httpsOpts.path, '/');

    const crossSiteHttpsOpts = resolveCookieOptions(
      makeMockReq({ headers: { 'x-forwarded-proto': 'https', 'sec-fetch-site': 'cross-site' } }),
      3600,
      true
    );
    assert.equal(crossSiteHttpsOpts.sameSite, 'none');
    assert.equal(crossSiteHttpsOpts.secure, true);
    assert.equal((crossSiteHttpsOpts as { partitioned?: boolean }).partitioned, true);

    const httpOpts = resolveCookieOptions(makeMockReq({ protocol: 'http', headers: {} }), 3600, true);
    assert.equal(httpOpts.httpOnly, true);
    assert.equal(httpOpts.secure, false);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    if (prevCookieSecure === undefined) delete process.env.COOKIE_SECURE;
    else process.env.COOKIE_SECURE = prevCookieSecure;
    if (prevSameSite === undefined) delete process.env.COOKIE_SAMESITE;
    else process.env.COOKIE_SAMESITE = prevSameSite;
  }

  // 3. CSRF token signing & verification
  const secret = crypto.randomBytes(32).toString('hex');
  const token = generateSignedCsrfToken(secret);
  assert.equal(verifySignedCsrfToken(token, secret), true);
  assert.equal(verifySignedCsrfToken(token, crypto.randomBytes(32).toString('hex')), false);
  assert.equal(verifySignedCsrfToken('invalid.token.sig', secret), false);
  assert.equal(verifyCsrfToken('abc123', 'abc123'), true);
  assert.equal(verifyCsrfToken('abc123', 'abc124'), false);
  assert.equal(verifyCsrfToken(undefined, 'abc123'), false);

  // 4. Same-origin enforcement
  assert.equal(isSameOriginRequest(makeMockReq({ headers: { host: 'cms.example.com', origin: 'https://cms.example.com' } })), true);
  assert.equal(isSameOriginRequest(makeMockReq({ headers: { host: 'cms.example.com', origin: 'https://evil.example.com' } })), false);
  assert.equal(isSameOriginRequest(makeMockReq({ headers: { host: 'cms.example.com', origin: 'null' } })), false);
  assert.equal(isSameOriginRequest(makeMockReq({ headers: { host: 'cms.example.com', 'sec-fetch-site': 'cross-site' } })), false);

  // 5. Log secret redaction
  const redacted = redactSecrets({
    password: 'super-secret-password',
    db_pass: 'db-secret',
    sessionToken: 'tok_abc',
    authorization: 'Bearer xyz',
    nested: {
      privateKey: '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----',
      cookie: 'bh_session=123',
      safeField: 'hello',
    },
    pemString: '-----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY-----',
  }) as Record<string, unknown>;
  assert.equal(redacted.password, '[REDACTED]');
  assert.equal(redacted.db_pass, '[REDACTED]');
  assert.equal(redacted.sessionToken, '[REDACTED]');
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.pemString, '[REDACTED_PRIVATE_KEY]');
  const nested = redacted.nested as Record<string, unknown>;
  assert.equal(nested.privateKey, '[REDACTED]');
  assert.equal(nested.cookie, '[REDACTED]');
  assert.equal(nested.safeField, 'hello');

  // Verify CmsLogger redacts on disk
  const tmpLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-sec-log-'));
  try {
    const logger = new CmsLogger(tmpLogDir, 'info', false);
    logger.error('test', 'Failed auth', { password: 'leaked-password', safe: 'ok' });
    const raw = fs.readFileSync(logger.getLogFilePath(), 'utf8');
    assert.equal(raw.includes('leaked-password'), false);
    assert.equal(raw.includes('[REDACTED]'), true);
    assert.equal(raw.includes('"safe":"ok"'), true);
  } finally {
    fs.rmSync(tmpLogDir, { recursive: true, force: true });
  }
});

test('Phase 5.5D Defensive Security: HTTP headers, CSP, path denial, authz, rate limit, session & error responses', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-sec-http-'));
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const dbPath = path.join(workDir, 'private', 'data', 'sec-test.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(path.join(workDir, 'private', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'private', 'config', 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: new Date().toISOString(),
      installationId: 'sec-test-install',
      version: '1.1.8',
      siteName: 'Security Test CMS',
      siteUrl: 'http://127.0.0.1:3000',
      adminPath: '/super-admin',
      timezone: 'UTC',
      language: 'en',
      backupRetentionCount: 5,
      logLevel: 'warn',
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath },
    }),
    'utf8'
  );
  const seedDb = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  const seedMig = new MigrationEngine(seedDb, path.join(workDir, 'private', 'updates', 'state'));
  await seedMig.runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(seedDb, 'Security Test CMS');
  await seedDb.close();

  const { app, ctx } = await createCmsApp({ appRoot: workDir, releaseDir: process.cwd(), consoleLogging: false });

  try {
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    const saPass = await hashPassword('SuperAdmin!2026');
    const taPass = await hashPassword('TenantAdmin!2026');
    await db.query(
      `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, 'super_admin', 'active', ?, ?)`,
      ['sec-sa@baskethunt.local', 'Sec Super Admin', saPass, now, now]
    );
    const saRow = (await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = ?`, ['sec-sa@baskethunt.local'])).rows[0]!;
    await db.query(
      `INSERT INTO ${db.table('administrators')} (email, full_name, password_hash, role, status, created_at, updated_at)
       VALUES (?, ?, ?, 'tenant_admin', 'active', ?, ?)`,
      ['sec-ta@baskethunt.local', 'Sec Tenant Admin', taPass, now, now]
    );
    const taRow = (await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = ?`, ['sec-ta@baskethunt.local'])).rows[0]!;

    await app.ready();

    // 1. Security headers & CSP on /login
    const loginRes = await app.inject({ method: 'GET', url: '/login' });
    assert.equal(loginRes.statusCode, 200);
    const csp = String(loginRes.headers['content-security-policy'] || '');
    assert.ok(csp.includes("default-src 'self'"), `Missing default-src 'self' in CSP: ${csp}`);
    assert.ok(csp.includes("object-src 'none'"), `Missing object-src 'none' in CSP: ${csp}`);
    assert.ok(csp.includes("base-uri 'self'"), `Missing base-uri 'self' in CSP: ${csp}`);
    assert.ok(csp.includes("form-action 'self'"), `Missing form-action 'self' in CSP: ${csp}`);
    assert.equal(loginRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(loginRes.headers['referrer-policy'], 'same-origin');
    assert.equal(loginRes.headers['x-robots-tag'], 'noindex, nofollow');
    assert.equal(loginRes.headers['cache-control'], 'no-store, private');

    // 2. Private config, source, and log file HTTP access denial
    const blockedPaths = [
      '/private/config/app.json',
      '/shared/config/app.json',
      '/log/stderr.log',
      '/log/cms.log',
      '/logs/cms.log',
      '/.env',
      '/.git/config',
      '/app.cjs',
      '/package.json',
      '/src/server.ts',
      '/bootstrap/supervisor.mjs',
      '/migrations/0001_initial_schema.ts',
      '/node_modules/fastify/package.json',
    ];
    for (const url of blockedPaths) {
      const r = await app.inject({ method: 'GET', url });
      assert.equal(r.statusCode, 404, `Expected 404 for sensitive path ${url}, got ${r.statusCode}`);
    }

    // 3. Super Admin route protection (unauthenticated & tenant_admin)
    const unauthSa = await app.inject({ method: 'GET', url: '/super-admin/updates', headers: { accept: 'application/json' } });
    assert.equal(unauthSa.statusCode, 401);

    const sessions = new SessionService(() => ctx.dbManager.get());
    const taSess = await sessions.create({ adminId: Number(taRow.id), ipAddress: '127.0.0.1', userAgent: 'sec-test' });
    const taSa = await app.inject({
      method: 'GET',
      url: '/super-admin/updates',
      headers: { accept: 'application/json', cookie: `${SESSION_COOKIE_NAME}=${taSess.rawToken}` },
    });
    assert.equal(taSa.statusCode, 403);

    // 4. Session reauthentication & revocation
    const saSess = await sessions.create({ adminId: Number(saRow.id), ipAddress: '127.0.0.1', userAgent: 'sec-test' });
    const validSa = await sessions.validate(saSess.rawToken);
    assert.ok(validSa);
    assert.equal(sessions.isReauthFresh(validSa), false);
    await sessions.markReauthVerified(validSa.idHash);
    const reauthedSa = await sessions.validate(saSess.rawToken);
    assert.ok(reauthedSa);
    assert.equal(sessions.isReauthFresh(reauthedSa), true);
    await sessions.revokeByHash(saSess.sessionIdHash);
    assert.equal(await sessions.validate(saSess.rawToken), null);

    // 5. Rate limiter lockout & recovery on success
    const limiter = new LoginRateLimiter(() => ctx.dbManager.get());
    for (let i = 0; i < LOGIN_MAX_ATTEMPTS; i++) {
      await limiter.record('victim@baskethunt.local', '203.0.113.10', false);
    }
    const blocked = await limiter.check('victim@baskethunt.local', '203.0.113.10');
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec > 0);
    await limiter.record('victim@baskethunt.local', '203.0.113.10', true);
    const unblocked = await limiter.check('victim@baskethunt.local', '203.0.113.10');
    assert.equal(unblocked.allowed, true);

    // 6. Audit history recording
    await ctx.audit.log({
      eventType: 'security.regression_check',
      actorEmail: 'sec-sa@baskethunt.local',
      summary: 'Phase 5.5D security regression test executed',
    });
    const recentAudit = await ctx.audit.listRecent(10);
    assert.ok(recentAudit.some((e) => e.event_type === 'security.regression_check'));
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    await app.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
