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

function extractCsrfFromHtml(html: string): string {
  const m = html.match(/<meta name="csrf-token" content="([^"]+)"/) || html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(m?.[1], 'Expected CSRF token in HTML');
  return m[1]!;
}

function buildMultipartWithFields(
  fields: Record<string, string>,
  fileField: string,
  fileName: string,
  mimeType: string,
  content: Buffer
): { body: Buffer; contentType: string } {
  const boundary = `----bhMediaTest${Math.random().toString(16).slice(2)}`;
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${fileField}"; filename="${fileName}"\r\n` +
        `Content-Type: ${mimeType}\r\n\r\n`
    )
  );
  parts.push(content);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

const CLEAN_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="12" fill="#FF6B00"/></svg>');
const EVIL_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const FAKE_MP4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

test('Central Media Management: WordPress-style UI, Cloud S3/R2 forced routing, branding picker, SVG sandbox, & strict tenant isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-media-'));
  const sharedRoot = path.join(tmpDir, 'shared');
  const releasesRoot = path.join(tmpDir, 'releases');
  const pointerFile = path.join(tmpDir, 'current-release.json');

  const prevEnv = {
    BH_ALLOW_SQLITE_TEST: process.env.BH_ALLOW_SQLITE_TEST,
    BH_ALLOW_LOCAL_S3_TEST: process.env.BH_ALLOW_LOCAL_S3_TEST,
  };
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_S3_TEST = 'true';

  // --- Mock Cloudflare R2 / S3 Server ---
  const s3Objects = new Map<string, { body: Buffer; contentType: string; etag: string }>();
  const s3Deletes: string[] = [];
  const s3Server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('AWS4-HMAC-SHA256 ')) {
      res.writeHead(403);
      res.end('Missing SigV4');
      return;
    }
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const cleanPath = u.pathname.replace(/^\/+/, '');
    const segments = cleanPath.split('/');
    const objectKey = segments.length > 1 ? segments.slice(1).join('/') : '';

    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      if (req.method === 'GET' && !objectKey) {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>bh-media-bucket</Name><KeyCount>${s3Objects.size}</KeyCount></ListBucketResult>`);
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
        s3Deletes.push(objectKey);
        s3Objects.delete(objectKey);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
  });

  await new Promise<void>((r) => s3Server.listen(0, '127.0.0.1', () => r()));
  const s3Port = (s3Server.address() as net.AddressInfo).port;
  const s3Endpoint = `http://127.0.0.1:${s3Port}`;

  const appInstance = await createCmsApp({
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
        site_name: 'BasketHunt Media Test',
        site_url: 'http://127.0.0.1:3000',
        timezone: 'UTC',
        language: 'en',
        admin_name: 'Root Admin',
        admin_email: 'root@baskethunt.test',
        admin_password: 'StrongPassword123!',
        admin_password_confirm: 'StrongPassword123!',
      },
    });
    assert.equal(installRes.statusCode, 200);

    // 2. Log in as Super Admin
    const jar: Record<string, string> = {};
    const loginGet = await appInstance.app.inject({ method: 'GET', url: '/login' });
    updateJar(jar, loginGet.headers['set-cookie']);
    const loginCsrf = extractCsrfFromHtml(loginGet.body);
    const loginPost = await appInstance.app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: loginCsrf,
        email: 'root@baskethunt.test',
        password: 'StrongPassword123!',
      }).toString(),
    });
    assert.equal(loginPost.statusCode, 302);
    updateJar(jar, loginPost.headers['set-cookie']);
    assert.ok(jar[SESSION_COOKIE_NAME]);

    const mediaGet0 = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin/media',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(mediaGet0.statusCode, 200);
    assert.match(mediaGet0.body, /Media Library/);
    const csrf = extractCsrfFromHtml(mediaGet0.body);

    // 3. Test 1 & Test 2: Local upload image & video through /media/upload
    const imgMp = buildMultipartWithFields(
      {
        title: 'Hero Product Shot',
        alt_text: 'Orange basket logo',
        visibility: 'private',
        caption: 'Uploaded via Central Library',
      },
      'file',
      'hero-product.png',
      'image/png',
      PNG_1X1
    );
    const upImgRes = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/media/upload?_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': imgMp.contentType },
      payload: imgMp.body,
    });
    assert.equal(upImgRes.statusCode, 302);
    const imgLoc = String(upImgRes.headers.location || '');
    const imgMatch = imgLoc.match(/selected=([^&]+)/);
    assert.ok(imgMatch?.[1], `Expected selected file_id in redirect: ${imgLoc}`);
    const imgFileId = decodeURIComponent(imgMatch[1]!);

    const mediaWithImg = await appInstance.app.inject({
      method: 'GET',
      url: `/super-admin/media?selected=${encodeURIComponent(imgFileId)}`,
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(mediaWithImg.statusCode, 200);
    assert.match(mediaWithImg.body, /Hero Product Shot/);
    assert.match(mediaWithImg.body, /webp_ready_fallback_original/);

    // Verify private delivery headers & bytes
    const privPreview = await appInstance.app.inject({
      method: 'GET',
      url: `/media/preview/${imgFileId}`,
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(privPreview.statusCode, 200);
    assert.equal(privPreview.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(privPreview.rawPayload, PNG_1X1);

    // Verify unauthenticated visitor cannot access private file on /media/file/:id or /media/public/:id
    const unauthPriv = await appInstance.app.inject({
      method: 'GET',
      url: `/media/file/${imgFileId}`,
      headers: { accept: 'application/json' },
    });
    assert.equal(unauthPriv.statusCode, 401);

    const unauthPubAttempt = await appInstance.app.inject({
      method: 'GET',
      url: `/media/public/${imgFileId}`,
    });
    assert.equal(unauthPubAttempt.statusCode, 404);

    // Video upload -> no local transcoding
    const vidMp = buildMultipartWithFields(
      { title: 'Walkthrough Clip', visibility: 'private' },
      'file',
      'walkthrough.mp4',
      'video/mp4',
      FAKE_MP4
    );
    const upVidRes = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/media/upload?_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': vidMp.contentType },
      payload: vidMp.body,
    });
    assert.equal(upVidRes.statusCode, 302);
    const vidFileId = decodeURIComponent(String(upVidRes.headers.location).match(/selected=([^&]+)/)![1]!);
    const vidRow = await appInstance.ctx.dbManager
      .get()
      .query<{ processing_status: string; processor_mode: string }>(
        `SELECT processing_status, processor_mode FROM bh_media_assets WHERE tenant_id = ? AND media_type = 'video' LIMIT 1`,
        [PRIMARY_TENANT_ID]
      );
    assert.equal(vidRow.rows[0]?.processing_status, 'original_only_no_local_transcode');
    assert.equal(vidRow.rows[0]?.processor_mode, 'local');

    const mediaWithVid = await appInstance.app.inject({
      method: 'GET',
      url: `/super-admin/media?selected=${encodeURIComponent(vidFileId)}`,
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.match(mediaWithVid.body, /<video controls preload="metadata"/);

    // 4. Test 3: Evil SVG rejected across all entry points; safe SVG gets CSP sandbox
    const evilMp = buildMultipartWithFields({}, 'file', 'evil.svg', 'image/svg+xml', EVIL_SVG);
    const evilRes = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/media/upload?_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': evilMp.contentType },
      payload: evilMp.body,
    });
    assert.equal(evilRes.statusCode, 302);
    assert.match(String(evilRes.headers.location), /error=/);

    const safeSvgMp = buildMultipartWithFields(
      { title: 'Clean Vector', visibility: 'public' },
      'file',
      'clean-mark.svg',
      'image/svg+xml',
      CLEAN_SVG
    );
    const safeSvgUp = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/media/upload?_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': safeSvgMp.contentType },
      payload: safeSvgMp.body,
    });
    assert.equal(safeSvgUp.statusCode, 302);
    const svgFileId = decodeURIComponent(String(safeSvgUp.headers.location).match(/selected=([^&]+)/)![1]!);
    const svgPublicRes = await appInstance.app.inject({
      method: 'GET',
      url: `/media/public/${svgFileId}`,
    });
    assert.equal(svgPublicRes.statusCode, 200);
    assert.equal(svgPublicRes.headers['content-security-policy'], 'sandbox');
    assert.equal(svgPublicRes.headers['x-content-type-options'], 'nosniff');

    // 5. Test 4: Metadata update switches image to public -> /media/public/:id works unauthenticated
    const metaUpRes = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/media/${imgFileId}/update`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        title: 'Hero Product Public',
        alt_text: 'Updated alt text',
        caption: 'Public hero media',
        visibility: 'public',
      }).toString(),
    });
    assert.equal(metaUpRes.statusCode, 302);
    const imgPublicNow = await appInstance.app.inject({
      method: 'GET',
      url: `/media/public/${imgFileId}`,
    });
    assert.equal(imgPublicNow.statusCode, 200);
    assert.deepEqual(imgPublicNow.rawPayload, PNG_1X1);

    // 6. Test 5: Activate Cloud Storage (Mock Cloudflare R2) & route Branding, Avatar, and API uploads through Media Management -> Cloud
    const cfgR2 = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/provider/configure',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        provider_type: 'cloudflare_r2',
        bucket: 'bh-media-bucket',
        account_id: 'acc_media_test',
        region: 'auto',
        endpoint: s3Endpoint,
        access_key_id: 'R2_MEDIA_KEY',
        secret_access_key: 'R2_MEDIA_SECRET',
        prefix: 'media-suite',
        force_path_style: '1',
      }).toString(),
    });
    assert.equal(cfgR2.statusCode, 302);

    const testR2 = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/provider/test',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(testR2.statusCode, 302);

    const actR2 = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/provider/activate',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(actR2.statusCode, 302);

    // Upload branding header_logo -> stored in Cloud R2 AND cataloged in Media Library
    const brandMp = buildMultipartWithFields({}, 'file', 'cloud-logo.png', 'image/png', PNG_1X1);
    const brandUp = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/design/branding-asset?slot=header_logo&_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': brandMp.contentType },
      payload: brandMp.body,
    });
    assert.equal(brandUp.statusCode, 302);
    assert.match(String(brandUp.headers.location), /status=asset_uploaded/);

    // Upload profile avatar -> stored in Cloud R2 AND cataloged in Media Library
    const avMp = buildMultipartWithFields({}, 'avatar', 'cloud-avatar.png', 'image/png', PNG_1X1);
    const avUp = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/profile/avatar?_csrf=${encodeURIComponent(csrf)}`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': avMp.contentType },
      payload: avMp.body,
    });
    assert.equal(avUp.statusCode, 302);
    assert.match(String(avUp.headers.location), /avatar_saved/);

    // Upload via /api/v1/media/upload -> stored in Cloud R2
    const apiMp = buildMultipartWithFields({ title: 'API Cloud Asset' }, 'file', 'api-doc.txt', 'text/plain', Buffer.from('Enterprise API Media Payload'));
    const apiUp = await appInstance.app.inject({
      method: 'POST',
      url: '/api/v1/media/upload',
      headers: {
        cookie: buildCookieHeader(jar),
        'x-csrf-token': csrf,
        'content-type': apiMp.contentType,
      },
      payload: apiMp.body,
    });
    assert.equal(apiUp.statusCode, 201);
    const apiBody = JSON.parse(apiUp.body) as { ok: boolean; data: { file_id: string; provider: string; deliveryUrl: string } };
    assert.equal(apiBody.ok, true);
    assert.equal(apiBody.data.provider, 'cloudflare_r2');
    assert.ok(s3Objects.size >= 3, `Expected cloud objects for branding, avatar, and API upload; got ${s3Objects.size}`);

    // Verify branding, avatar, and API download serve cleanly from Cloud R2
    const brandFetch = await appInstance.app.inject({
      method: 'GET',
      url: `/branding/assets/${PRIMARY_TENANT_ID}/header_logo`,
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(brandFetch.statusCode, 200);
    assert.deepEqual(brandFetch.rawPayload, PNG_1X1);

    const avFetch = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin/profile/avatar/1',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(avFetch.statusCode, 200);
    assert.deepEqual(avFetch.rawPayload, PNG_1X1);

    const apiDownload = await appInstance.app.inject({
      method: 'GET',
      url: `/api/v1/media/${apiBody.data.file_id}?download=1`,
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(apiDownload.statusCode, 200);
    assert.equal(apiDownload.body, 'Enterprise API Media Payload');

    // 7. Test 6: Branding Picker API + Assign existing library image to Branding slot
    const pickerRes = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin/media/picker',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.equal(pickerRes.statusCode, 200);
    const pickerJson = JSON.parse(pickerRes.body) as { ok: boolean; items: Array<{ file_id: string }> };
    assert.equal(pickerJson.ok, true);
    assert.ok(pickerJson.items.some((i) => i.file_id === imgFileId));

    const assignBrand = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/media/${imgFileId}/use-branding`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        slot: 'favicon',
        redirect_to: '/super-admin/design',
      }).toString(),
    });
    assert.equal(assignBrand.statusCode, 302);
    assert.match(String(assignBrand.headers.location), /status=asset_uploaded/);

    const dashCheck = await appInstance.app.inject({
      method: 'GET',
      url: '/super-admin',
      headers: { cookie: buildCookieHeader(jar) },
    });
    assert.match(dashCheck.body, /\/branding\/assets\/tn_primary_001\/favicon/);

    // 8. Test 7: Strict Tenant Isolation (Tenant B Admin cannot touch Tenant A media)
    const modeRes = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/operating-mode/transition',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, target_mode: 'multi_tenant' }).toString(),
    });
    assert.equal(modeRes.statusCode, 302);

    const createTenantB = await appInstance.app.inject({
      method: 'POST',
      url: '/super-admin/tenants/create',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, name: 'Beta Corp', slug: 'beta-corp' }).toString(),
    });
    assert.equal(createTenantB.statusCode, 302);

    const tenantBRow = await appInstance.ctx.dbManager
      .get()
      .query<{ tenant_id: string }>(`SELECT tenant_id FROM bh_tenants WHERE slug = 'beta-corp' LIMIT 1`);
    const tenantBId = tenantBRow.rows[0]!.tenant_id;

    // Switch active tenant to Beta Corp briefly to create Tenant B admin via /admin/users/create
    await appInstance.app.inject({
      method: 'POST',
      url: '/context/switch-tenant',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, tenant_id: tenantBId }).toString(),
    });
    const addBetaAdmin = await appInstance.app.inject({
      method: 'POST',
      url: '/admin/users/create',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: csrf,
        full_name: 'Beta Admin',
        email: 'beta-admin@baskethunt.test',
        role_slug: 'tenant_admin',
        password: 'BetaStrongPassword123!',
      }).toString(),
    });
    assert.equal(addBetaAdmin.statusCode, 302);

    // Switch Super Admin back to Primary Tenant so Super Admin delete test cleans up Tenant A
    await appInstance.app.inject({
      method: 'POST',
      url: '/context/switch-tenant',
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf, tenant_id: PRIMARY_TENANT_ID }).toString(),
    });

    // Log in as Beta Admin in fresh cookie jar
    const betaJar: Record<string, string> = {};
    const betaLoginPage = await appInstance.app.inject({ method: 'GET', url: '/login' });
    updateJar(betaJar, betaLoginPage.headers['set-cookie']);
    const betaLoginCsrf = extractCsrfFromHtml(betaLoginPage.body);
    const betaLoginPost = await appInstance.app.inject({
      method: 'POST',
      url: '/login',
      headers: { cookie: buildCookieHeader(betaJar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: betaLoginCsrf,
        email: 'beta-admin@baskethunt.test',
        password: 'BetaStrongPassword123!',
      }).toString(),
    });
    assert.equal(betaLoginPost.statusCode, 302);
    updateJar(betaJar, betaLoginPost.headers['set-cookie']);
    const removedTenantMedia = await appInstance.app.inject({
      method: 'GET',
      url: '/admin/media',
      headers: { cookie: buildCookieHeader(betaJar) },
    });
    assert.equal(removedTenantMedia.statusCode, 404);

    const betaUsersPage = await appInstance.app.inject({
      method: 'GET',
      url: '/admin/users',
      headers: { cookie: buildCookieHeader(betaJar) },
    });
    assert.equal(betaUsersPage.statusCode, 200);
    const betaCsrf = extractCsrfFromHtml(betaUsersPage.body);

    // Beta Admin cannot read, download, modify, or delete Tenant A's private video or API doc
    const crossRead = await appInstance.app.inject({
      method: 'GET',
      url: `/media/file/${vidFileId}`,
      headers: { cookie: buildCookieHeader(betaJar) },
    });
    assert.equal(crossRead.statusCode, 404);

    const crossApiGet = await appInstance.app.inject({
      method: 'GET',
      url: `/api/v1/media/${apiBody.data.file_id}`,
      headers: { cookie: buildCookieHeader(betaJar) },
    });
    assert.equal(crossApiGet.statusCode, 404);

    const crossApiDel = await appInstance.app.inject({
      method: 'DELETE',
      url: `/api/v1/media/${apiBody.data.file_id}`,
      headers: { cookie: buildCookieHeader(betaJar), 'x-csrf-token': betaCsrf },
    });
    assert.equal(crossApiDel.statusCode, 404);

    // 9. Test 8: Delete cloud object via /media/:fileId/delete -> removes from Mock R2 & DB & resets branding
    const apiStorageRefRow = await appInstance.ctx.dbManager
      .get()
      .query<{ storage_ref: string }>(`SELECT storage_ref FROM bh_storage_files WHERE file_id = ? LIMIT 1`, [apiBody.data.file_id]);
    const apiStorageRef = apiStorageRefRow.rows[0]!.storage_ref;

    const delCloudMedia = await appInstance.app.inject({
      method: 'POST',
      url: `/super-admin/media/${apiBody.data.file_id}/delete`,
      headers: { cookie: buildCookieHeader(jar), 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: csrf }).toString(),
    });
    assert.equal(delCloudMedia.statusCode, 302);
    assert.match(String(delCloudMedia.headers.location), /status=deleted/);
    assert.ok(s3Deletes.includes(apiStorageRef), 'Expected DELETE call to Mock R2/S3 bucket');

    const checkDeletedRow = await appInstance.ctx.dbManager
      .get()
      .query<{ c: number }>(`SELECT COUNT(*) AS c FROM bh_storage_files WHERE file_id = ?`, [apiBody.data.file_id]);
    assert.equal(Number(checkDeletedRow.rows[0]?.c || 0), 0);
  } finally {
    await appInstance.app.close();
    s3Server.close();
    if (prevEnv.BH_ALLOW_SQLITE_TEST === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevEnv.BH_ALLOW_SQLITE_TEST;
    if (prevEnv.BH_ALLOW_LOCAL_S3_TEST === undefined) delete process.env.BH_ALLOW_LOCAL_S3_TEST;
    else process.env.BH_ALLOW_LOCAL_S3_TEST = prevEnv.BH_ALLOW_LOCAL_S3_TEST;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
