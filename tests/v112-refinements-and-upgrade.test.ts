import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createCmsApp } from '../src/core/app-factory.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { cleanHumanTitleFromFilename, parseImageDimensions } from '../src/enterprise/media-metadata.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTemplateDirs(root: string): void {
  for (const dir of ['views', 'public', 'migrations', 'bootstrap', 'scripts', 'deploy']) {
    if (fs.existsSync(dir)) {
      fs.cpSync(dir, path.join(root, dir), { recursive: true });
    }
  }
  for (const file of ['app.cjs', 'ecosystem.config.cjs', 'package.json', 'package-lock.json']) {
    if (fs.existsSync(file)) {
      fs.copyFileSync(file, path.join(root, file));
    }
  }
}

function tinyPng(width = 120, height = 80): Buffer {
  const buf = Buffer.alloc(32, 0);
  buf[0] = 0x89;
  buf[1] = 0x50;
  buf[2] = 0x4e;
  buf[3] = 0x47;
  buf[4] = 0x0d;
  buf[5] = 0x0a;
  buf[6] = 0x1a;
  buf[7] = 0x0a;
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('v1.1.2 Sidebar route-aware state, Module Center Media & Optimization isolation, Media Library separation & layered metadata', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const root = createTempDir('bh-v112-ui-');
  copyTemplateDirs(root);

  // Unit checks for layered metadata helpers
  const dims = parseImageDimensions(tinyPng(640, 480), 'image/png');
  assert.deepEqual(dims, { width: 640, height: 480 });

  const genericClean = cleanHumanTitleFromFilename('IMG_0042_2026-12-27.png');
  assert.equal(genericClean.isGeneric, true);
  const descriptiveClean = cleanHumanTitleFromFilename('product-hero-banner-2026-12-27.png');
  assert.equal(descriptiveClean.isGeneric, false);
  assert.equal(descriptiveClean.title, 'Product Hero Banner');

  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });
  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'v1.1.2 Test Site', siteUrl: 'https://v112.test', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@v112.test', password: 'OwnerPassword123!', confirmPassword: 'OwnerPassword123!' },
    });

    const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };

    // 1. Verify route-aware serverOpenGroup on /modules, /modules/media, /media, and /super-admin
    const modPage = await app.inject({ method: 'GET', url: '/super-admin/modules', headers });
    assert.equal(modPage.statusCode, 200);
    assert.match(modPage.body, /data-open-group="modules"/);

    const modMedia = await app.inject({ method: 'GET', url: '/super-admin/modules/media', headers });
    assert.equal(modMedia.statusCode, 200);
    assert.match(modMedia.body, /data-open-group="modules"/);
    assert.match(modMedia.body, /Save Media &amp; Optimization Policy/);

    const mediaPage = await app.inject({ method: 'GET', url: '/super-admin/media', headers });
    assert.equal(mediaPage.statusCode, 200);
    assert.match(mediaPage.body, /data-open-group="services"/);
    assert.equal(mediaPage.body.includes('Storage Backend'), false);

    const saPage = await app.inject({ method: 'GET', url: '/super-admin', headers });
    assert.equal(saPage.statusCode, 200);
    assert.match(saPage.body, /data-open-group="core"/);

    // 2. Save Media & Optimization policy inside Module Center
    const policyRes = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/media/policy',
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: session.csrfToken,
        compression_quality: '88',
        max_upload_mb: '40',
        webp_enabled: 'on',
        thumbnail_enabled: 'on',
        auto_clean_filenames: 'on',
        auto_generate_title: 'on',
        auto_generate_alt_text: 'on',
      }).toString(),
    });
    assert.equal(policyRes.statusCode, 302);
    assert.equal(policyRes.headers.location?.startsWith('/super-admin/modules/media?msg='), true);

    // 3. Upload generic image -> flags needsReview; descriptive image -> contextual altText
    const genericRec = await ctx.media.uploadMedia({
      tenantId: 'ten_primary',
      ownerEmail: 'owner@v112.test',
      originalName: 'IMG_0042.png',
      mimeType: 'image/png',
      buffer: tinyPng(320, 240),
    });
    assert.equal(genericRec.width, 320);
    assert.equal(genericRec.height, 240);
    assert.equal(genericRec.alt_text, '');
    assert.equal(genericRec.needsReview, true);

    const descRec = await ctx.media.uploadMedia({
      tenantId: 'ten_primary',
      ownerEmail: 'owner@v112.test',
      originalName: 'product-hero-banner.png',
      mimeType: 'image/png',
      buffer: tinyPng(1200, 630),
    });
    assert.equal(descRec.title, 'Product Hero Banner');
    assert.equal(descRec.alt_text, 'Product Hero Banner');
    assert.equal(descRec.needsReview, false);

    // 4. Decorative toggle & explicit regeneration
    const dec = await ctx.media.updateMediaMetadata({
      fileId: descRec.file_id,
      tenantId: 'ten_primary',
      isDecorative: true,
    });
    assert.equal(dec?.isDecorative, true);
    assert.equal(dec?.alt_text, '');
    assert.equal(dec?.needsReview, false);

    const regen = await ctx.media.updateMediaMetadata({
      fileId: descRec.file_id,
      tenantId: 'ten_primary',
      isDecorative: false,
    });
    assert.equal(regen?.isDecorative, false);
    const regen2 = await ctx.media.regenerateMediaMetadata(descRec.file_id, 'ten_primary');
    assert.equal(regen2?.alt_text, 'Product Hero Banner');
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
