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
import { PRIMARY_TENANT_ID } from '../src/enterprise/bootstrap.js';
import { ACTIVE_TENANT_COOKIE } from '../src/enterprise/enterprise-context.js';
import { hasPermission } from '../src/enterprise/rbac-service.js';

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

function buildCookieHeader(jar: Record<string, string>): string {
  return Object.entries(jar)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function extractCsrfFromHtml(html: string): string {
  const m = html.match(/<meta name="csrf-token" content="([^"]+)"/) || html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(m?.[1], 'Expected CSRF token in HTML');
  return m[1]!;
}

function derLen(len: number): number[] {
  if (len < 128) return [len];
  if (len < 256) return [0x81, len];
  return [0x82, (len >> 8) & 0xff, len & 0xff];
}

function derWrap(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag, ...derLen(body.length)]), body]);
}

function generateSelfSignedX509Cert(): { certPem: string; privateKey: crypto.KeyObject } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const version = derWrap(0xa0, derWrap(0x02, Buffer.from([2])));
  const serial = derWrap(0x02, Buffer.from([1]));
  const sha256RsaOid = derWrap(0x06, Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]));
  const algId = derWrap(0x30, sha256RsaOid, Buffer.from([0x05, 0x00]));
  const cnOid = derWrap(0x06, Buffer.from([0x55, 0x04, 0x03]));
  const name = derWrap(0x30, derWrap(0x31, derWrap(0x30, cnOid, derWrap(0x0c, Buffer.from('MockSAMLIdP', 'utf8')))));
  const validity = derWrap(
    0x30,
    derWrap(0x17, Buffer.from('250101000000Z', 'ascii')),
    derWrap(0x17, Buffer.from('350101000000Z', 'ascii'))
  );
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const tbs = derWrap(0x30, version, serial, algId, name, validity, name, spki);
  const sig = crypto.sign('sha256', tbs, privateKey);
  const sigBitString = derWrap(0x03, Buffer.from([0x00]), sig);
  const certDer = derWrap(0x30, tbs, algId, sigBitString);
  const b64Lines = certDer.toString('base64').match(/.{1,64}/g) || [];
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64Lines.join('\n')}\n-----END CERTIFICATE-----`;
  // Sanity-check with Node's X509Certificate parser
  new crypto.X509Certificate(certPem);
  return { certPem, privateKey };
}

function buildSignedSamlResponse(params: {
  privateKey: crypto.KeyObject;
  idpEntityId: string;
  audience: string;
  email: string;
  name: string;
  role: string;
  appsJson: string;
}): string {
  const signedInfo = [
    '<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">',
    '<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>',
    '<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>',
    '<ds:Reference URI="#_resp1"><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod><ds:DigestValue>dGVzdA==</ds:DigestValue></ds:Reference>',
    '</ds:SignedInfo>',
  ].join('');
  const sigVal = crypto.sign('sha256', Buffer.from(signedInfo, 'utf8'), params.privateKey).toString('base64');
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_resp1" Version="2.0" IssueInstant="${nowIso}">`,
    `<saml:Issuer>${params.idpEntityId}</saml:Issuer>`,
    '<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>',
    `<saml:Assertion ID="_assert1" Version="2.0" IssueInstant="${nowIso}">`,
    `<saml:Issuer>${params.idpEntityId}</saml:Issuer>`,
    `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${signedInfo}<ds:SignatureValue>${sigVal}</ds:SignatureValue></ds:Signature>`,
    `<saml:Subject><saml:NameID>${params.email}</saml:NameID></saml:Subject>`,
    `<saml:Conditions NotBefore="${nowIso}" NotOnOrAfter="${futureIso}"><saml:AudienceRestriction><saml:Audience>${params.audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`,
    '<saml:AttributeStatement>',
    `<saml:Attribute Name="email"><saml:AttributeValue>${params.email}</saml:AttributeValue></saml:Attribute>`,
    `<saml:Attribute Name="name"><saml:AttributeValue>${params.name}</saml:AttributeValue></saml:Attribute>`,
    `<saml:Attribute Name="role"><saml:AttributeValue>${params.role}</saml:AttributeValue></saml:Attribute>`,
    `<saml:Attribute Name="apps"><saml:AttributeValue>${params.appsJson.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</saml:AttributeValue></saml:Attribute>`,
    '</saml:AttributeStatement>',
    '</saml:Assertion>',
    '</samlp:Response>',
  ].join('');
  return xml;
}

test('SESv2 send-only IAM fix, SAML 2.0 + App Switcher, DB tenant persistence, RBAC custom roles, and Plugin SDK gateway', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-ent-feat-'));
  const prevEnv = {
    BH_ALLOW_SQLITE_TEST: process.env.BH_ALLOW_SQLITE_TEST,
    BH_ALLOW_LOCAL_SES_TEST: process.env.BH_ALLOW_LOCAL_SES_TEST,
    BH_ALLOW_LOCAL_OIDC_TEST: process.env.BH_ALLOW_LOCAL_OIDC_TEST,
    BH_ALLOW_LOCAL_COMM_TEST: process.env.BH_ALLOW_LOCAL_COMM_TEST,
  };
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_SES_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_OIDC_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_COMM_TEST = 'true';

  // Mock Amazon SESv2 endpoint:
  // - Rejects requests missing AWS4-HMAC-SHA256
  // - For invalid Access Key 'AKIAINVALID', returns 403 InvalidSignatureException
  // - For send-only IAM Access Key 'AKIASENDONLY', returns 403 AccessDeniedException on GET /v2/email/account,
  //   and 200 MessageId on POST /v2/email/outbound-emails (asserting ConfigurationSetName & region scope)
  const sesOutboundCalls: Array<{ auth: string; body: Record<string, unknown> }> = [];
  const sesServer = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('AWS4-HMAC-SHA256 ')) {
      res.writeHead(403, { 'x-amzn-errortype': 'IncompleteSignature' });
      res.end(JSON.stringify({ message: 'Missing AWS4 signature' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (auth.includes('Credential=AKIAINVALID/')) {
        res.writeHead(403, { 'x-amzn-errortype': 'InvalidSignatureException', 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'The request signature we calculated does not match the signature you provided.' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v2/email/account') {
        res.writeHead(403, { 'x-amzn-errortype': 'AccessDeniedException', 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            Context: null,
            Message:
              'User: arn:aws:iam::770937608732:user/baskethunt-cms-mailer is not authorized to perform: ses:GetAccount on resource: * because no identity-based policy allows the ses:GetAccount action',
          })
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/v2/email/outbound-emails') {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        sesOutboundCalls.push({ auth, body: parsed });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ MessageId: 'sesv2-sendonly-001' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((r) => sesServer.listen(0, '127.0.0.1', () => r()));
  const sesPort = (sesServer.address() as net.AddressInfo).port;
  const sesEndpoint = `http://127.0.0.1:${sesPort}`;

  const { app, ctx } = await createCmsApp({
    appRoot: process.cwd(),
    sharedRoot: path.join(tmpDir, 'shared'),
    releasesRoot: path.join(tmpDir, 'releases'),
    pointerFile: path.join(tmpDir, 'current-release.json'),
    consoleLogging: false,
    skipAutoReload: true,
  });

  try {
    // 1. Install CMS cleanly
    const installGet = await app.inject({ method: 'GET', url: '/install' });
    const installCsrf = installGet.headers['set-cookie']
      ? (Array.isArray(installGet.headers['set-cookie']) ? installGet.headers['set-cookie'] : [installGet.headers['set-cookie']])
          .find((c) => c.startsWith(`${CSRF_COOKIE_NAME}=`))!
          .split(';')[0]!
          .slice(CSRF_COOKIE_NAME.length + 1)
      : '';
    const installRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: {
        cookie: `${CSRF_COOKIE_NAME}=${installCsrf}`,
        'x-csrf-token': installCsrf,
        'content-type': 'application/json',
      },
      payload: {
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'BasketHunt Feature Verification',
        site_url: 'http://127.0.0.1:3000',
        timezone: 'UTC',
        language: 'en',
        admin_name: 'Super Verification',
        admin_email: 'super@baskethunt.test',
        admin_password: 'StrongPassword123!',
        admin_password_confirm: 'StrongPassword123!',
      },
    });
    assert.equal(installRes.statusCode, 200);

    // 2. Log in as Super Admin and verify empty App Switcher by default + rounded logo styling
    const jar: Record<string, string> = {};
    const loginGet = await app.inject({ method: 'GET', url: '/login' });
    updateJar(jar, loginGet.headers['set-cookie']);
    const loginPost = await app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: extractCsrfFromHtml(loginGet.body),
        email: 'super@baskethunt.test',
        password: 'StrongPassword123!',
      }).toString(),
    });
    assert.equal(loginPost.statusCode, 302);
    updateJar(jar, loginPost.headers['set-cookie']);

    const dashRes = await app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(dashRes.statusCode, 200);
    assert.doesNotMatch(dashRes.body, /Connected Applications|Central Management/);
    const workspace = await app.inject({ url: '/app', headers: { cookie: buildCookieHeader(jar) } });
    assert.match(workspace.body, /No applications are available yet/);
    const csrf = extractCsrfFromHtml(dashRes.body);

    const cssRes = await app.inject({ method: 'GET', url: '/assets/css/baskethunt.css' });
    assert.equal(cssRes.statusCode, 200);
    assert.match(cssRes.body, /\.bh-brand-wordmark[\s\S]*border-radius:\s*8px/);

    // 3. Communication Center: 8 tabs & Amazon SESv2 send-only IAM fix
    const commPage = await app.inject({
      method: 'GET',
      url: '/super-admin/modules/communication',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(commPage.statusCode, 200);
    for (const tabKey of ['overview', 'providers', 'identity', 'sms', 'whatsapp', 'voice', 'central', 'outbox']) {
      assert.ok(commPage.body.includes(`commTab === '${tabKey}'`), `Expected Communication Center tab "${tabKey}"`);
    }

    // 3a) Invalid IAM signature must fail cleanly and NOT mark verified
    const sesBadCfg = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/configure',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        target: 'local',
        tab: 'providers',
        delivery_engine: 'amazon_ses',
        ses_region: 'ap-south-1',
        ses_access_key_id: 'AKIAINVALID',
        ses_secret_access_key: 'bad-secret-value',
        ses_endpoint_override: sesEndpoint,
        from_name: 'BasketHunt Mailer',
        from_email: 'noreply@baskethunt.test',
      }).toString(),
    });
    assert.equal(sesBadCfg.statusCode, 302);

    const sesBadTest = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/test',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, target: 'local', tab: 'providers' }).toString(),
    });
    assert.equal(sesBadTest.statusCode, 302);
    assert.match(String(sesBadTest.headers.location), /error=.*Invalid%20IAM/i);

    // 3b) Valid send-only IAM key accepts HTTP 403 ses:GetAccount & sends live test email with ConfigurationSetName + ap-south-1 scope
    const sesGoodCfg = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/configure',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        target: 'local',
        tab: 'providers',
        delivery_engine: 'amazon_ses',
        ses_region: 'ap-south-1',
        ses_access_key_id: 'AKIASENDONLY',
        ses_secret_access_key: 'valid-sendonly-secret',
        ses_configuration_set: 'bh-transactional-set',
        ses_endpoint_override: sesEndpoint,
        from_name: 'BasketHunt Mailer',
        from_email: 'noreply@baskethunt.test',
      }).toString(),
    });
    assert.equal(sesGoodCfg.statusCode, 302);

    const sesGoodTest = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/email/test',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        target: 'local',
        tab: 'providers',
        test_recipient: 'qa@baskethunt.test',
      }).toString(),
    });
    assert.equal(sesGoodTest.statusCode, 302);
    assert.match(String(sesGoodTest.headers.location), /msg=.*ses%3ASendEmail%20verified/i);
    assert.equal(sesOutboundCalls.length, 1);
    assert.ok(sesOutboundCalls[0]!.auth.includes('/ap-south-1/ses/aws4_request'));
    assert.equal(sesOutboundCalls[0]!.body.ConfigurationSetName, 'bh-transactional-set');

    // 4. SAML 2.0 SP: Metadata, XXE rejection, invalid signature rejection, valid assertion login + Directory Apps Sync
    const { certPem, privateKey: samlPrivKey } = generateSelfSignedX509Cert();
    const idpEntityId = 'https://idp.baskethunt.test/saml2';

    const samlCfgRes = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/identity/saml/configure',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        provider_label: 'BasketHunt Central SAML',
        idp_entity_id: idpEntityId,
        sso_url: 'https://idp.baskethunt.test/sso',
        sp_entity_id: 'http://127.0.0.1:3000/auth/saml/metadata',
        idp_certificate: certPem,
        auto_provision: '1',
      }).toString(),
    });
    assert.equal(samlCfgRes.statusCode, 302);
    assert.match(String(samlCfgRes.headers.location), /tab=saml/);

    const samlTestRes = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/identity/saml/test',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(samlTestRes.statusCode, 302);
    assert.match(String(samlTestRes.headers.location), /SAML%202\.0%20verified/);

    const metaRes = await app.inject({ method: 'GET', url: '/auth/saml/metadata' });
    assert.equal(metaRes.statusCode, 200);
    assert.match(metaRes.body, /AssertionConsumerService/);

    const samlJar: Record<string, string> = {};
    const samlStart = await app.inject({ method: 'GET', url: '/auth/saml/login', headers: { host: '127.0.0.1:3000' } });
    assert.equal(samlStart.statusCode, 302);
    updateJar(samlJar, samlStart.headers['set-cookie']);
    const ssoRedirect = new URL(String(samlStart.headers.location));
    const relayState = ssoRedirect.searchParams.get('RelayState') || '';
    assert.ok(ssoRedirect.searchParams.get('SAMLRequest'));

    // 4a) XXE payload must be rejected
    const xxeRes = await app.inject({
      method: 'POST',
      url: '/auth/saml/acs',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        SAMLResponse: Buffer.from('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><Response/>', 'utf8').toString('base64'),
      }).toString(),
    });
    assert.equal(xxeRes.statusCode, 302);
    assert.match(String(xxeRes.headers.location), /error=.*DOCTYPE/i);

    // 4b) Tampered XML SignedInfo / signature must be rejected
    const tamperedXml = buildSignedSamlResponse({
      privateKey: samlPrivKey,
      idpEntityId,
      audience: 'http://127.0.0.1:3000/auth/saml/metadata',
      email: 'saml-user@baskethunt.test',
      name: 'SAML Lead',
      role: 'tenant_admin',
      appsJson: '[]',
    }).replace('dGVzdA==', 'ZmFrZURpZ2VzdA==');
    const tamperedRes = await app.inject({
      method: 'POST',
      url: '/auth/saml/acs',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ SAMLResponse: Buffer.from(tamperedXml, 'utf8').toString('base64') }).toString(),
    });
    assert.equal(tamperedRes.statusCode, 302);
    assert.match(String(tamperedRes.headers.location), /error=.*signature/i);

    // 4b-ii) Multiple Assertion elements (XSW) must be rejected
    const xswXml = buildSignedSamlResponse({
      privateKey: samlPrivKey,
      idpEntityId,
      audience: 'http://127.0.0.1:3000/auth/saml/metadata',
      email: 'saml-user@baskethunt.test',
      name: 'SAML Lead',
      role: 'tenant_admin',
      appsJson: '[]',
    }).replace('</samlp:Response>', '<saml:Assertion ID="_evil"><saml:Subject><saml:NameID>evil@baskethunt.test</saml:NameID></saml:Subject></saml:Assertion></samlp:Response>');
    const xswRes = await app.inject({
      method: 'POST',
      url: '/auth/saml/acs',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ SAMLResponse: Buffer.from(xswXml, 'utf8').toString('base64') }).toString(),
    });
    assert.equal(xswRes.statusCode, 302);
    assert.match(String(xswRes.headers.location), /error=.*multiple%20Assertion/i);

    // 4c) Valid signed SAML Assertion provisions user + populates Directory Apps Switcher!
    const validXml = buildSignedSamlResponse({
      privateKey: samlPrivKey,
      idpEntityId,
      audience: 'http://127.0.0.1:3000/auth/saml/metadata',
      email: 'saml-lead@baskethunt.test',
      name: 'SAML Directory Lead',
      role: 'tenant_admin',
      appsJson: JSON.stringify([
        { slug: 'bh-orders', name: 'Orders Portal', launchUrl: 'https://orders.baskethunt.test', description: 'Fulfillment' },
      ]),
    });
    const acsOk = await app.inject({
      method: 'POST',
      url: '/auth/saml/acs',
      headers: { cookie: buildCookieHeader(samlJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        SAMLResponse: Buffer.from(validXml, 'utf8').toString('base64'),
        RelayState: relayState,
      }).toString(),
    });
    assert.equal(acsOk.statusCode, 302);
    assert.equal(acsOk.headers.location, '/admin/users');
    updateJar(samlJar, acsOk.headers['set-cookie']);
    assert.ok(samlJar[SESSION_COOKIE_NAME], 'SAML ACS login must issue session cookie');

    // Verify SAML user sees assigned Directory App in the App Switcher
    const samlTenantView = await app.inject({
      method: 'GET',
      url: '/app',
      headers: { cookie: buildCookieHeader(samlJar) },
    });
    assert.equal(samlTenantView.statusCode, 200);
    assert.ok(samlTenantView.body.includes('Orders Portal'), 'App Switcher must render Directory apps synced from SAML claims');

    // 5. Multi-tenant sessions.active_tenant_id persistence (DB persists active tenant even without cookie)
    await app.inject({
      method: 'POST',
      url: '/super-admin/operating-mode/transition',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, target_mode: 'multi_tenant' }).toString(),
    });
    await app.inject({
      method: 'POST',
      url: '/super-admin/tenants/create',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, name: 'Gamma Division', slug: 'gamma-division' }).toString(),
    });
    const gammaRow = await ctx.dbManager
      .get()
      .query<{ tenant_id: string }>(`SELECT tenant_id FROM bh_tenants WHERE slug = 'gamma-division' LIMIT 1`);
    const gammaId = gammaRow.rows[0]!.tenant_id;

    const switchRes = await app.inject({
      method: 'POST',
      url: '/context/switch-tenant',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, tenant_id: gammaId }).toString(),
    });
    assert.equal(switchRes.statusCode, 302);
    // Intentionally send ONLY session cookie (omit ACTIVE_TENANT_COOKIE) and verify activeTenant resolves from DB session!
    const orgWithoutTenantCookie = await app.inject({
      method: 'GET',
      url: '/super-admin/organization-profile',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${jar[SESSION_COOKIE_NAME]}` },
    });
    assert.equal(orgWithoutTenantCookie.statusCode, 200);
    assert.ok(
      orgWithoutTenantCookie.body.includes(gammaId),
      'Active tenant context must persist via sessions.active_tenant_id in DB'
    );

    // 6. Granular RBAC custom roles, privilege-escalation blocks, server-side /updates block, and role deletion
    const badCustomRole = await app.inject({
      method: 'POST',
      url: '/super-admin/security/roles/create',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        name: 'Rogue Role',
        scope: 'tenant',
        permissions: 'platform:super:all',
      }).toString(),
    });
    assert.equal(badCustomRole.statusCode, 302);
    assert.match(String(badCustomRole.headers.location), /error=/);

    const goodCustomRole = await app.inject({
      method: 'POST',
      url: '/super-admin/security/roles/create',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        name: 'Brand Editor',
        scope: 'tenant',
        permissions: 'tenant:app:read,tenant:branding:edit',
      }).toString(),
    });
    assert.equal(goodCustomRole.statusCode, 302);
    assert.match(String(goodCustomRole.headers.location), /status=role_created/);

    const samlUserRow = await ctx.dbManager
      .get()
      .query<{ id: number }>(`SELECT id FROM bh_administrators WHERE email = 'saml-lead@baskethunt.test' LIMIT 1`);
    const samlUserId = samlUserRow.rows[0]!.id;

    // Assign custom role `brand_editor` to `saml-lead@baskethunt.test`
    const assignRes = await app.inject({
      method: 'POST',
      url: '/super-admin/security/users/assign',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        user_id: String(samlUserId),
        role_slug: 'brand_editor',
        tenant_id: PRIMARY_TENANT_ID,
      }).toString(),
    });
    assert.equal(assignRes.statusCode, 302);
    assert.match(String(assignRes.headers.location), /status=user_role_assigned/);

    assert.equal(await hasPermission(ctx, samlUserId, 'brand_editor', 'tenant:branding:edit', PRIMARY_TENANT_ID), true);
    assert.equal(await hasPermission(ctx, samlUserId, 'brand_editor', 'tenant:users:manage', PRIMARY_TENANT_ID), false);
    assert.equal(await hasPermission(ctx, samlUserId, 'brand_editor', 'platform:update:execute', PRIMARY_TENANT_ID), false);

    // Non-super-admin lacks `platform:update:execute` -> /updates returns 403
    const updatesBlocked = await app.inject({
      method: 'GET',
      url: '/super-admin/updates',
      headers: { cookie: buildCookieHeader(samlJar) },
    });
    assert.equal(updatesBlocked.statusCode, 403);

    // Delete custom role moves assigned user cleanly to `viewer`
    const delRole = await app.inject({
      method: 'POST',
      url: '/super-admin/security/roles/brand_editor/delete',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(delRole.statusCode, 302);
    const afterDelRole = await ctx.dbManager
      .get()
      .query<{ role: string }>(`SELECT role FROM bh_administrators WHERE id = ?`, [samlUserId]);
    assert.equal(afterDelRole.rows[0]?.role, 'viewer');

    // 7. Strict Plugin SDK & Governed API Gateway (/api/v1/plugins/:pluginId/:operation)
    // Switch Super Admin back to primary tenant for API key creation
    await app.inject({
      method: 'POST',
      url: '/context/switch-tenant',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, tenant_id: PRIMARY_TENANT_ID }).toString(),
    });

    // Reject non-compliant plugin
    const badPluginRes = await app.inject({
      method: 'POST',
      url: '/super-admin/plugins/validate-install',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        plugin_id: 'thirdparty-media',
        name: 'Rogue Transcoder',
        version: '1.0.0',
        author: 'ExternalCorp',
        source_snippet: 'import multer from "multer"; exec("ffmpeg -i a.mp4 b.mp4");',
      }).toString(),
    });
    assert.equal(badPluginRes.statusCode, 302);
    assert.match(String(badPluginRes.headers.location), /tab=compliance&error=/);

    // Install approved catalog plugin `bh-content-blocks`
    const catInstall = await app.inject({
      method: 'POST',
      url: '/super-admin/plugins/catalog/install',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, plugin_id: 'bh-content-blocks' }).toString(),
    });
    assert.equal(catInstall.statusCode, 302);
    assert.match(String(catInstall.headers.location), /status=catalog_plugin_installed/);

    // Verify plugin permissions were registered WITHOUT self-granting to non-super roles
    const viewerPermCheck = await hasPermission(ctx, samlUserId, 'viewer', 'bh_content_blocks:read', PRIMARY_TENANT_ID);
    assert.equal(viewerPermCheck, false, 'Installed plugins must never self-grant permissions to roles');

    // Create two scoped API keys: one WITH bh_content_blocks:read, one WITHOUT
    const createReadKey = await app.inject({
      method: 'POST',
      url: '/super-admin/developer/api-keys/create',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${jar[SESSION_COOKIE_NAME]}; ${ACTIVE_TENANT_COOKIE}=${PRIMARY_TENANT_ID}`, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, name: 'Blocks Reader', scopes: 'bh_content_blocks:read' }).toString(),
    });
    const readKey = decodeURIComponent(String(createReadKey.headers.location).split('new_key=')[1] || '');
    assert.ok(readKey.startsWith('bh_live_'));

    const createNarrowKey = await app.inject({
      method: 'POST',
      url: '/super-admin/developer/api-keys/create',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${jar[SESSION_COOKIE_NAME]}; ${ACTIVE_TENANT_COOKIE}=${PRIMARY_TENANT_ID}`, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, name: 'Narrow Key', scopes: 'analytics:write' }).toString(),
    });
    const narrowKey = decodeURIComponent(String(createNarrowKey.headers.location).split('new_key=')[1] || '');

    // Governed gateway succeeds with required scope & blocks missing scope
    const okGw = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/bh-content-blocks/list',
      headers: { authorization: `Bearer ${readKey}` },
    });
    assert.equal(okGw.statusCode, 200);
    assert.equal(okGw.json().pluginId, 'bh-content-blocks');

    const deniedGw = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/bh-content-blocks/list',
      headers: { authorization: `Bearer ${narrowKey}` },
    });
    assert.equal(deniedGw.statusCode, 403);

    // Deactivate plugin -> operations automatically disabled and gateway returns 403
    await app.inject({
      method: 'POST',
      url: '/super-admin/plugins/bh-content-blocks/toggle',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, status: 'inactive' }).toString(),
    });
    const disabledGw = await app.inject({
      method: 'GET',
      url: '/api/v1/plugins/bh-content-blocks/list',
      headers: { authorization: `Bearer ${readKey}` },
    });
    assert.equal(disabledGw.statusCode, 403);
  } finally {
    await app.close();
    sesServer.close();
    process.env.BH_ALLOW_SQLITE_TEST = prevEnv.BH_ALLOW_SQLITE_TEST;
    process.env.BH_ALLOW_LOCAL_SES_TEST = prevEnv.BH_ALLOW_LOCAL_SES_TEST;
    process.env.BH_ALLOW_LOCAL_OIDC_TEST = prevEnv.BH_ALLOW_LOCAL_OIDC_TEST;
    process.env.BH_ALLOW_LOCAL_COMM_TEST = prevEnv.BH_ALLOW_LOCAL_COMM_TEST;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
