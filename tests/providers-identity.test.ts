import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { computeTotpAtCounter } from '../src/auth/totp.js';
import { PRIMARY_TENANT_ID } from '../src/enterprise/bootstrap.js';

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string | null {
  if (!setCookieHeader) return null;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    if (raw.startsWith(`${name}=`)) {
      return raw.split(';')[0]?.slice(name.length + 1) ?? null;
    }
  }
  return null;
}

function buildCookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function updateJar(jar: Record<string, string>, setCookie: string | string[] | undefined): void {
  if (!setCookie) return;
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const raw of list) {
    const eq = raw.indexOf('=');
    const semi = raw.indexOf(';');
    if (eq <= 0) continue;
    const name = raw.slice(0, eq).trim();
    const val = (semi === -1 ? raw.slice(eq + 1) : raw.slice(eq + 1, semi)).trim();
    if (!val || /Max-Age=0/i.test(raw)) {
      delete jar[name];
    } else {
      jar[name] = val;
    }
  }
}

function buildMultipart(fieldName: string, fileName: string, mimeType: string, content: Buffer): { body: Buffer; contentType: string } {
  const boundary = `----bhProvTest${Math.random().toString(16).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${fileName}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`
  );
  const foot = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    body: Buffer.concat([head, content, foot]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function extractCsrfFromHtml(html: string): string {
  const m = html.match(/<meta name="csrf-token" content="([^"]+)"/) || html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(m?.[1], 'Expected CSRF token in HTML');
  return m[1]!;
}

// 1x1 PNG
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

test('Restart persistence, custom login branding (no moon toggle), OIDC SSO + role mapping, TOTP MFA, R2/S3, and SMTP/SES', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-prov-'));
  const sharedRoot = path.join(tmpDir, 'shared');
  const releasesRoot = path.join(tmpDir, 'releases');
  const pointerFile = path.join(tmpDir, 'current-release.json');

  const prevEnv = {
    BH_ALLOW_SQLITE_TEST: process.env.BH_ALLOW_SQLITE_TEST,
    BH_ALLOW_LOCAL_OIDC_TEST: process.env.BH_ALLOW_LOCAL_OIDC_TEST,
    BH_ALLOW_LOCAL_S3_TEST: process.env.BH_ALLOW_LOCAL_S3_TEST,
    BH_ALLOW_LOCAL_SES_TEST: process.env.BH_ALLOW_LOCAL_SES_TEST,
  };
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_OIDC_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_S3_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_SES_TEST = 'true';

  // --- Start Mock OIDC Server ---
  const { publicKey: oidcPubKey, privateKey: oidcPrivKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const oidcPubJwk = { ...(oidcPubKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'bh-oidc-k1', alg: 'RS256', use: 'sig' };
  const issuedCodes = new Map<string, { nonce: string; challenge: string }>();
  let oidcBaseUrl = '';

  const oidcServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', oidcBaseUrl);
    if (req.method === 'GET' && u.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: oidcBaseUrl,
          authorization_endpoint: `${oidcBaseUrl}/authorize`,
          token_endpoint: `${oidcBaseUrl}/token`,
          userinfo_endpoint: `${oidcBaseUrl}/userinfo`,
          jwks_uri: `${oidcBaseUrl}/jwks`,
          end_session_endpoint: `${oidcBaseUrl}/logout`,
        })
      );
      return;
    }
    if (req.method === 'GET' && u.pathname === '/jwks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [oidcPubJwk] }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/authorize') {
      const state = u.searchParams.get('state') || '';
      const nonce = u.searchParams.get('nonce') || '';
      const challenge = u.searchParams.get('code_challenge') || '';
      const redirectUri = u.searchParams.get('redirect_uri') || '';
      const code = `code_${crypto.randomBytes(8).toString('hex')}`;
      issuedCodes.set(code, { nonce, challenge });
      const cb = new URL(redirectUri);
      cb.searchParams.set('code', code);
      cb.searchParams.set('state', state);
      res.writeHead(302, { location: cb.toString() });
      res.end();
      return;
    }
    if (req.method === 'POST' && u.pathname === '/token') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const code = params.get('code') || '';
        const verifier = params.get('code_verifier') || '';
        const rec = issuedCodes.get(code);
        if (!rec) {
          res.writeHead(400);
          res.end('invalid_code');
          return;
        }
        const computedChallenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        assert.equal(computedChallenge, rec.challenge, 'PKCE code_verifier S256 mismatch');

        const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'bh-oidc-k1', typ: 'JWT' })).toString('base64url');
        const nowSec = Math.floor(Date.now() / 1000);
        const payloadB64 = Buffer.from(
          JSON.stringify({
            iss: oidcBaseUrl,
            aud: 'bh-test-client',
            sub: 'oidc-sub-9001',
            email: 'oidc-lead@baskethunt.test',
            name: 'OIDC Tenant Lead',
            role: 'corp_tenant_lead',
            nonce: rec.nonce,
            iat: nowSec,
            exp: nowSec + 300,
          })
        ).toString('base64url');
        const signingInput = `${headerB64}.${payloadB64}`;
        const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), oidcPrivKey).toString('base64url');

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'at_mock_1', id_token: `${signingInput}.${sig}`, token_type: 'Bearer', expires_in: 300 }));
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/userinfo') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sub: 'oidc-sub-9001', email: 'oidc-lead@baskethunt.test', name: 'OIDC Tenant Lead', role: 'corp_tenant_lead' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  // --- Start Mock S3/R2 Bucket Server ---
  const s3Objects = new Map<string, { body: Buffer; contentType: string; etag: string }>();
  const s3Server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('AWS4-HMAC-SHA256 ')) {
      res.writeHead(403);
      res.end('Missing AWS4-HMAC-SHA256 signature');
      return;
    }
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pathClean = u.pathname.replace(/^\/+/, '');
    const slashIdx = pathClean.indexOf('/');
    const objectKey = slashIdx === -1 ? '' : decodeURIComponent(pathClean.slice(slashIdx + 1));

    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      if (req.method === 'GET' && !objectKey) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>bh-bucket</Name><KeyCount>${s3Objects.size}</KeyCount></ListBucketResult>`);
        return;
      }
      if (req.method === 'PUT' && objectKey) {
        const etag = `"${crypto.createHash('md5').update(bodyBuf).digest('hex')}"`;
        s3Objects.set(objectKey, {
          body: bodyBuf,
          contentType: String(req.headers['content-type'] || 'application/octet-stream'),
          etag,
        });
        res.writeHead(200, { etag });
        res.end();
        return;
      }
      if (req.method === 'GET' && objectKey) {
        const obj = s3Objects.get(objectKey);
        if (!obj) {
          res.writeHead(404);
          res.end('NoSuchKey');
          return;
        }
        res.writeHead(200, { 'content-type': obj.contentType, etag: obj.etag });
        res.end(obj.body);
        return;
      }
      if (req.method === 'DELETE' && objectKey) {
        s3Objects.delete(objectKey);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });

  // --- Start Mock SMTP Server ---
  const smtpMessages: string[] = [];
  const smtpServer = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sock.write('220 mock-smtp.baskethunt.test ESMTP\r\n');
    let buf = '';
    let inData = false;
    let currentData = '';
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (inData) {
          if (line === '.') {
            inData = false;
            smtpMessages.push(currentData);
            currentData = '';
            sock.write('250 2.0.0 Ok queued\r\n');
          } else {
            currentData += `${line}\r\n`;
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          sock.write('250-mock-smtp.baskethunt.test\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper.startsWith('AUTH ')) {
          sock.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
          sock.write('250 2.1.5 Ok\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          sock.write('221 2.0.0 Bye\r\n');
          sock.end();
        } else {
          sock.write('250 Ok\r\n');
        }
      }
    });
  });

  // --- Start Mock Amazon SESv2 Server ---
  const sesSentPayloads: Array<Record<string, unknown>> = [];
  const sesServer = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('AWS4-HMAC-SHA256 ')) {
      res.writeHead(403);
      res.end('Unauthorized');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v2/email/account') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ProductionAccessEnabled: true, SendingEnabled: true }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v2/email/outbound-emails') {
        sesSentPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ MessageId: `ses-${crypto.randomBytes(4).toString('hex')}` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await Promise.all([
    new Promise<void>((r) => oidcServer.listen(0, '127.0.0.1', () => r())),
    new Promise<void>((r) => s3Server.listen(0, '127.0.0.1', () => r())),
    new Promise<void>((r) => smtpServer.listen(0, '127.0.0.1', () => r())),
    new Promise<void>((r) => sesServer.listen(0, '127.0.0.1', () => r())),
  ]);

  const oidcPort = (oidcServer.address() as net.AddressInfo).port;
  oidcBaseUrl = `http://127.0.0.1:${oidcPort}`;
  const s3Port = (s3Server.address() as net.AddressInfo).port;
  const s3Endpoint = `http://127.0.0.1:${s3Port}`;
  const smtpPort = (smtpServer.address() as net.AddressInfo).port;
  const sesPort = (sesServer.address() as net.AddressInfo).port;
  const sesEndpoint = `http://127.0.0.1:${sesPort}`;

  let appInstance = await createCmsApp({
    appRoot: process.cwd(),
    sharedRoot,
    releasesRoot,
    pointerFile,
    consoleLogging: false,
    skipAutoReload: true,
  });

  try {
    // 1. Install CMS
    const installGet = await appInstance.app.inject({ method: 'GET', url: '/install' });
    const preCsrf = extractCookieValue(installGet.headers['set-cookie'], CSRF_COOKIE_NAME)!;
    const installRes = await appInstance.app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${preCsrf}`,
        'x-csrf-token': preCsrf,
        'content-type': 'application/json',
      },
      payload: {
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'BasketHunt Persistence Test',
        site_url: 'http://127.0.0.1:3000',
        timezone: 'UTC',
        language: 'en',
        admin_name: 'Super Root',
        admin_email: 'root@baskethunt.test',
        admin_password: 'StrongPassword123!',
        admin_password_confirm: 'StrongPassword123!',
      },
    });
    assert.equal(installRes.statusCode, 200);

    // 2. Log in
    const jar: Record<string, string> = {};
    const loginGet = await appInstance.app.inject({ method: 'GET', url: '/login' });
    updateJar(jar, loginGet.headers['set-cookie']);
    const loginCsrf = extractCsrfFromHtml(loginGet.body);
    assert.ok(!loginGet.body.includes('bhThemeToggle'), 'Login page must not include dark-mode moon toggle');

    const loginPost = await appInstance.app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: loginCsrf, email: 'root@baskethunt.test', password: 'StrongPassword123!' }).toString(),
    });
    assert.equal(loginPost.statusCode, 302);
    updateJar(jar, loginPost.headers['set-cookie']);

    const dashRes = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(dashRes.statusCode, 200);
    assert.ok(dashRes.body.includes('bh-page-skeleton'), 'Admin layout must include skeleton preloader overlay');
    let csrf = extractCsrfFromHtml(dashRes.body);

    // 3. Upload custom header logo & favicon
    for (const slot of ['header_logo', 'favicon']) {
      const mp = buildMultipart('asset', `${slot}.png`, 'image/png', PNG_1X1);
      const up = await appInstance.app.inject({
        method: 'POST',
        url: `/super-admin/design/branding-asset?_csrf=${encodeURIComponent(csrf)}&slot=${slot}`,
        headers: { cookie: buildCookieHeader(jar), 'content-type': mp.contentType },
        payload: mp.body,
      });
      assert.equal(up.statusCode, 302);
    }

    // Transition to Multi-Tenant Mode first, then create a second tenant via /tenants/create
    const modeRes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/operating-mode/transition',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, target_mode: 'multi_tenant' }).toString(),
    });
    assert.equal(modeRes.statusCode, 302);

    const tenantRes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/tenants/create',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, name: 'Acme Retail Group', slug: 'acme-retail' }).toString(),
    });
    assert.equal(tenantRes.statusCode, 302);

    // 4. Restart the application cleanly on the exact same sharedRoot & verify FULL database + file persistence!
    await appInstance.app.close();
    appInstance = await createCmsApp({
      appRoot: process.cwd(),
      sharedRoot,
      releasesRoot,
      pointerFile,
      consoleLogging: false,
      skipAutoReload: true,
    });
    assert.equal(appInstance.ctx.configStore.isInstalled(), true, 'App must remain installed after restart');

    // Verify tenants survived
    const persistedTenants = await appInstance.ctx.dbManager
      .get()
      .query<{ slug: string }>(`SELECT slug FROM bh_tenants WHERE slug = 'acme-retail'`);
    assert.equal(persistedTenants.rows.length, 1, 'Created tenant must persist after restart');

    // Verify /login renders custom branding logo & favicon (even unauthenticated)
    const loginAfterRestart = await appInstance.app.inject({ method: 'GET', url: '/login' });
    assert.equal(loginAfterRestart.statusCode, 200);
    assert.ok(loginAfterRestart.body.includes('/branding/public/header_logo'), 'Login page must display uploaded primary header logo');
    assert.ok(loginAfterRestart.body.includes('/branding/public/favicon'), 'Login page must display uploaded primary favicon');
    assert.ok(!loginAfterRestart.body.includes('bhThemeToggle'), 'Login page must not render theme toggle');

    const publicLogoRes = await appInstance.app.inject({ method: 'GET', url: '/branding/public/header_logo' });
    assert.equal(publicLogoRes.statusCode, 200);
    assert.deepEqual(publicLogoRes.rawPayload, PNG_1X1);

    // Re-check authenticated session also persisted across restart!
    const dashAfterRestart = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(dashAfterRestart.statusCode, 200, 'Authenticated DB session must persist across restart');
    csrf = extractCsrfFromHtml(dashAfterRestart.body);

    // 5. Module 1: Configure, Test Discovery/JWKS, Activate & Sign In with Real OIDC
    const oidcCfgRes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/identity/oidc/configure',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        preset: 'custom',
        provider_label: 'Corp Central SSO',
        issuer_url: oidcBaseUrl,
        client_id: 'bh-test-client',
        client_secret: 'super-secret-oidc-val',
        scopes: 'openid profile email',
        role_claim: 'role',
        auto_provision: '1',
        map_super_admin: 'corp_super',
        map_tenant_admin: 'corp_tenant_lead',
        map_app_admin: 'corp_app_admin',
        map_operator: 'corp_operator',
        map_viewer: 'corp_viewer',
      }).toString(),
    });
    assert.equal(oidcCfgRes.statusCode, 302);

    const oidcTestRes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/identity/oidc/test',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(oidcTestRes.statusCode, 302);
    assert.match(String(oidcTestRes.headers.location), /Discovery/);

    const oidcActivateRes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/identity/oidc/activate',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(oidcActivateRes.statusCode, 302);

    // New browser jar for OIDC user login
    const oidcJar: Record<string, string> = {};
    const oidcStart = await appInstance.app.inject({
      method: 'GET',
      url: '/auth/oidc/login',
      headers: { host: '127.0.0.1:3000' },
    });
    assert.equal(oidcStart.statusCode, 302);
    updateJar(oidcJar, oidcStart.headers['set-cookie']);

    // Follow mock OIDC /authorize over HTTP to capture redirect callback URL
    const authRes = await fetch(String(oidcStart.headers.location), { redirect: 'manual' });
    assert.equal(authRes.status, 302);
    const cbUrl = new URL(authRes.headers.get('location')!);

    const oidcCb = await appInstance.app.inject({
      method: 'GET',
      url: `${cbUrl.pathname}${cbUrl.search}`,
      headers: { cookie: buildCookieHeader(oidcJar) },
    });
    assert.equal(oidcCb.statusCode, 302);
    assert.equal(oidcCb.headers.location, '/admin/users');
    updateJar(oidcJar, oidcCb.headers['set-cookie']);
    assert.ok(oidcJar[SESSION_COOKIE_NAME], 'OIDC callback must issue an authenticated CMS session cookie');

    const provisionedRes = await appInstance.ctx.dbManager
      .get()
      .query<{ role: string; oidc_subject: string }>(`SELECT role, oidc_subject FROM bh_administrators WHERE email = 'oidc-lead@baskethunt.test' LIMIT 1`);
    assert.equal(provisionedRes.rows[0]?.role, 'tenant_admin');
    assert.equal(provisionedRes.rows[0]?.oidc_subject, 'oidc-sub-9001');

    // 6. Avatar Photo Upload + TOTP MFA Setup + Step-Up Challenge + Recovery Code Login + Global Sign-Out
    const avatarMp = buildMultipart('avatar', 'me.png', 'image/png', PNG_1X1);
    const avatarUp = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/profile/avatar?_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': avatarMp.contentType },
      payload: avatarMp.body,
    });
    assert.equal(avatarUp.statusCode, 302);
    const avatarFetch = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin/profile/avatar/1',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(avatarFetch.statusCode, 200);
    assert.deepEqual(avatarFetch.rawPayload, PNG_1X1);

    const mfaBegin = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/profile/mfa/begin',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(mfaBegin.statusCode, 302);
    updateJar(jar, mfaBegin.headers['set-cookie']);

    const profilePage = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin/profile',
      headers: { cookie: buildCookieHeader(jar) },
    });
    const secretMatch = profilePage.body.match(/Manual Base32 Secret<\/span>\s*<span class="bh-kv-val mono">([A-Z2-7]+)<\/span>/);
    assert.ok(secretMatch?.[1], 'Pending TOTP secret must render on /profile during enrollment');
    const totpCode = computeTotpAtCounter(secretMatch[1]!, Math.floor(Date.now() / 1000 / 30));

    const mfaConfirm = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/profile/mfa/confirm',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, totp_code: totpCode }).toString(),
    });
    assert.equal(mfaConfirm.statusCode, 302);
    updateJar(jar, mfaConfirm.headers['set-cookie']);

    const profileWithCodes = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin/profile',
      headers: { cookie: buildCookieHeader(jar) },
    });
    const codeMatches = [...profileWithCodes.body.matchAll(/class="bh-recovery-code mono">([0-9A-F]{4}-[0-9A-F]{4})<\/code>/g)];
    assert.equal(codeMatches.length, 8, 'Must generate and display 8 one-time MFA recovery codes');
    const firstRecoveryCode = codeMatches[0]![1]!;

    // Global sign-out revokes all sessions
    const globalOut = await appInstance.app.inject({
      method: 'POST',
      url: '/logout-all',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(globalOut.statusCode, 302);

    // Next password login must redirect to /login/mfa
    const mfaLoginJar: Record<string, string> = {};
    const l2 = await appInstance.app.inject({ method: 'GET', url: '/login' });
    updateJar(mfaLoginJar, l2.headers['set-cookie']);
    const l2Csrf = extractCsrfFromHtml(l2.body);
    const l2Post = await appInstance.app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: l2Csrf, email: 'root@baskethunt.test', password: 'StrongPassword123!' }).toString(),
    });
    assert.equal(l2Post.statusCode, 302);
    assert.equal(l2Post.headers.location, '/login/mfa');
    updateJar(mfaLoginJar, l2Post.headers['set-cookie']);

    // Recovery code unlocks session cleanly
    const mfaPage = await appInstance.app.inject({
      method: 'GET',
      url: '/login/mfa',
      headers: { cookie: buildCookieHeader(mfaLoginJar) },
    });
    assert.equal(mfaPage.statusCode, 200);
    const mfaCsrf = extractCsrfFromHtml(mfaPage.body);
    const mfaUnlock = await appInstance.app.inject({
      method: 'POST',
      url: '/login/mfa',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: mfaCsrf, code: firstRecoveryCode }).toString(),
    });
    assert.equal(mfaUnlock.statusCode, 302);
    assert.equal(mfaUnlock.headers.location, '/super-admin');
    updateJar(mfaLoginJar, mfaUnlock.headers['set-cookie']);

    const unlockedDash = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: buildCookieHeader(mfaLoginJar) },
    });
    csrf = extractCsrfFromHtml(unlockedDash.body);

    // 7. Module 3: Local upload -> Configure R2/S3 -> Bucket Test -> Activate -> Migrate Local (Preserve Originals) -> Cloud Upload & Download
    const localFileMp = buildMultipart('file', 'local-doc.txt', 'text/plain', Buffer.from('local-before-cloud-bytes'));
    const upLocal = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/modules/storage/upload?_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': localFileMp.contentType },
      payload: localFileMp.body,
    });
    assert.equal(upLocal.statusCode, 302);

    const s3Cfg = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/provider/configure',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        provider_type: 'cloudflare_r2',
        bucket: 'bh-bucket',
        account_id: '0123456789abcdef0123456789abcdef',
        region: 'auto',
        endpoint: s3Endpoint,
        prefix: 'prod',
        force_path_style: '1',
        access_key_id: 'R2ACCESSKEY',
        secret_access_key: 'R2SECRETKEY',
      }).toString(),
    });
    assert.equal(s3Cfg.statusCode, 302);

    const s3Test = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/provider/test',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(s3Test.statusCode, 302);
    assert.match(String(s3Test.headers.location), /verified/);

    const s3Activate = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/provider/activate',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(s3Activate.statusCode, 302);
    assert.match(String(s3Activate.headers.location), /msg=/);

    const migrateRes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/migrate-local',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(migrateRes.statusCode, 302);
    assert.match(String(migrateRes.headers.location), /Migration%20completed%3A%204%20of%204%20object/);
    const localMediaDir = path.join(sharedRoot, 'storage', 'media', PRIMARY_TENANT_ID);
    assert.equal(fs.readdirSync(localMediaDir).length, 4, 'Local originals (branding, avatar, storage) must be preserved after migration (PDF Sec 8.2)');

    // New upload goes directly to mock R2/S3
    const cloudMp = buildMultipart('file', 'cloud-image.png', 'image/png', PNG_1X1);
    const upCloud = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/modules/storage/upload?_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': cloudMp.contentType },
      payload: cloudMp.body,
    });
    assert.equal(upCloud.statusCode, 302);
    assert.match(String(upCloud.headers.location), /file_uploaded/);

    const cloudRow = await appInstance.ctx.dbManager
      .get()
      .query<{ file_id: string; provider: string }>(`SELECT file_id, provider FROM bh_storage_files WHERE original_name = 'cloud-image.png' LIMIT 1`);
    assert.equal(cloudRow.rows[0]?.provider, 'cloudflare_r2');

    const dlCloud = await appInstance.app.inject({
      method: 'GET',
      url: `/super-admin/modules/storage/files/${cloudRow.rows[0]!.file_id}`,
      headers: { cookie: buildCookieHeader(mfaLoginJar) },
    });
    assert.equal(dlCloud.statusCode, 200);
    assert.deepEqual(dlCloud.rawPayload, PNG_1X1);

    // 8. Module 8: Real Local SMTP Delivery + Real Central Amazon SESv2 Delivery
    const smtpCfg = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/configure',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        target: 'local',
        host: '127.0.0.1',
        port: String(smtpPort),
        security: 'plain',
        username: 'relay@baskethunt.test',
        password: 'smtp-password-1',
        from_name: 'BasketHunt Mailer',
        from_email: 'noreply@baskethunt.test',
      }).toString(),
    });
    assert.equal(smtpCfg.statusCode, 302);

    const smtpTest = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/test',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, target: 'local' }).toString(),
    });
    assert.equal(smtpTest.statusCode, 302);
    assert.match(String(smtpTest.headers.location), /verified/);

    const sendLocal = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/send',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        channel_key: 'email',
        recipient: 'ops@baskethunt.test',
        subject: 'Live SMTP Check',
        body_text: 'Real SMTP socket message payload.',
      }).toString(),
    });
    assert.equal(sendLocal.statusCode, 302);
    for (let i = 0; i < 40 && smtpMessages.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(smtpMessages.length, 1);
    assert.match(smtpMessages[0]!, /Live SMTP Check/);

    // Central Amazon SESv2
    const sesCfg = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/configure',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        target: 'central',
        provider: 'amazon_ses',
        ses_region: 'us-east-1',
        ses_access_key_id: 'AKIAEXAMPLESEStest',
        ses_secret_access_key: 'ses-secret-key-test',
        ses_endpoint_override: sesEndpoint,
        from_name: 'BasketHunt Central Mail',
        from_email: 'central@baskethunt.test',
      }).toString(),
    });
    assert.equal(sesCfg.statusCode, 302);

    const sesTest = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/test',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, target: 'central' }).toString(),
    });
    assert.equal(sesTest.statusCode, 302);
    assert.match(String(sesTest.headers.location), /verified/);

    const sesAct = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/activate',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, mode: 'central' }).toString(),
    });
    assert.equal(sesAct.statusCode, 302);

    const sendSes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/send',
      headers: { cookie: buildCookieHeader(mfaLoginJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        channel_key: 'email',
        recipient: 'lead@baskethunt.test',
        subject: 'Live SESv2 Check',
        body_text: 'Signed AWS SES outbound email.',
      }).toString(),
    });
    assert.equal(sendSes.statusCode, 302);
    for (let i = 0; i < 40 && sesSentPayloads.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(sesSentPayloads.length, 1);
  } finally {
    await appInstance.app.close();
    oidcServer.close();
    s3Server.close();
    smtpServer.close();
    sesServer.close();
    process.env.BH_ALLOW_SQLITE_TEST = prevEnv.BH_ALLOW_SQLITE_TEST;
    process.env.BH_ALLOW_LOCAL_OIDC_TEST = prevEnv.BH_ALLOW_LOCAL_OIDC_TEST;
    process.env.BH_ALLOW_LOCAL_S3_TEST = prevEnv.BH_ALLOW_LOCAL_S3_TEST;
    process.env.BH_ALLOW_LOCAL_SES_TEST = prevEnv.BH_ALLOW_LOCAL_SES_TEST;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
