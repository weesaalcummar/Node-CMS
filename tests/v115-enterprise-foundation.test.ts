import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { createCmsApp } from '../src/core/app-factory.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { JobsAndCacheService } from '../src/enterprise/jobs-cache.js';
import {
  dispatchSubChannelMessage,
  saveSubChannelConfig,
  testAndVerifySubChannel,
} from '../src/enterprise/comm-email-service.js';
import { convertAndStoreFaviconVariants, FAVICON_SIZES, readFaviconVariant } from '../src/enterprise/favicon-service.js';
import { reconcileTenantStorage, signStorageDownloadToken } from '../src/enterprise/s3-storage-service.js';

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

test('v1.1.5 Phase 1-7: JPEG favicon conversion, Super Admin route isolation, Comm adapter/outbox, Jobs, & Storage reconciliation', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const root = createTempDir('bh-v115-');
  copyTemplateDirs(root);

  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });
  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'v1.1.5 Enterprise', siteUrl: 'https://v115.test', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@v115.test', password: 'OwnerPassword123!', confirmPassword: 'OwnerPassword123!' },
    });

    const saSession = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
    const saHeaders = { cookie: `${SESSION_COOKIE_NAME}=${saSession.rawToken}` };

    // 1. Phase 1: Real JPEG -> 6 PNG favicon variants (16, 32, 48, 180, 192, 512)
    const jpegBuf = await sharp({
      create: { width: 128, height: 96, channels: 3, background: { r: 255, g: 107, b: 0 } },
    })
      .jpeg()
      .toBuffer();

    const favRes = await convertAndStoreFaviconVariants({
      ctx,
      tenantId: 'ten_primary',
      fileId: 'fil_test_jpeg_01',
      buffer: jpegBuf,
      mimeType: 'image/jpeg',
      fitMode: 'contain',
    });
    assert.equal(favRes.format, 'png');
    assert.deepEqual(favRes.sizes, FAVICON_SIZES);
    for (const s of FAVICON_SIZES) {
      const v = readFaviconVariant(ctx, 'ten_primary', 'fil_test_jpeg_01', s);
      assert.ok(v && v.mimeType === 'image/png');
      const meta = await sharp(v.buffer).metadata();
      assert.equal(meta.width, s);
      assert.equal(meta.height, s);
    }

    // Corrupted image rejected without wiping previous working icon
    await assert.rejects(
      () =>
        convertAndStoreFaviconVariants({
          ctx,
          tenantId: 'ten_primary',
          fileId: 'fil_bad_02',
          buffer: Buffer.from('not-an-image'),
          mimeType: 'image/jpeg',
        }),
      /Favicon conversion failed/
    );
    assert.ok(readFaviconVariant(ctx, 'ten_primary', 'fil_test_jpeg_01', 32));

    // 2. Phase 3: Super Admin route isolation & legacy redirects / retired POSTs
    const canonUpdates = await app.inject({ method: 'GET', url: '/super-admin/updates', headers: saHeaders });
    assert.equal(canonUpdates.statusCode, 200);

    const legacyGet = await app.inject({ method: 'GET', url: '/updates?tab=git', headers: saHeaders });
    assert.equal(legacyGet.statusCode, 302);
    assert.equal(legacyGet.headers.location, '/super-admin/updates?tab=git');

    const legacyPost = await app.inject({ method: 'POST', url: '/updates/git/check', headers: saHeaders });
    assert.equal(legacyPost.statusCode, 410);

    // Tenant admin rejected from /super-admin*
    const db = ctx.dbManager.get();
    const tInsert = await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at)
       VALUES ('Tenant Ops', 'tenant@v115.test', 'scrypt:disabled', 'tenant_admin', 'active', ?, ?)`,
      [new Date().toISOString(), new Date().toISOString()]
    );
    const tSess = await ctx.sessions.create({ adminId: Number(tInsert.insertId), ipAddress: '127.0.0.1', userAgent: 'test' });
    const tHeaders = { cookie: `${SESSION_COOKIE_NAME}=${tSess.rawToken}` };
    const tForbidden = await app.inject({ method: 'GET', url: '/super-admin/updates', headers: tHeaders });
    assert.equal(tForbidden.statusCode, 403);

    // 3. Phase 5: Communication Center authenticated GET verification & idempotent dispatch
    let authFail = true;
    let sendCount = 0;
    const gwServer = http.createServer((req, res) => {
      if (req.method === 'GET') {
        if (authFail) {
          res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST') {
        sendCount++;
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ messageId: 'prov_123', status: 'submitted' }));
        return;
      }
      res.writeHead(405).end();
    });
    await new Promise<void>((r) => gwServer.listen(0, '127.0.0.1', () => r()));
    const gwPort = (gwServer.address() as { port: number }).port;

    const prevAllowLocalComm = process.env.BH_ALLOW_LOCAL_COMM_TEST;
    process.env.BH_ALLOW_LOCAL_COMM_TEST = 'true';
    try {
      await saveSubChannelConfig(
        ctx,
        'sms',
        {
          providerLabel: 'Test SMS Gateway',
          endpointUrl: `http://127.0.0.1:${gwPort}/sms`,
          senderId: 'BASKET',
          apiKey: 'secret-sms-key',
        },
        'owner@v115.test'
      );

      // 401 must fail verification (unlike old HEAD bug)
      await assert.rejects(() => testAndVerifySubChannel(ctx, 'sms', 'owner@v115.test'), /authentication failed/i);

      // 200 passes verification
      authFail = false;
      const verifiedMsg = await testAndVerifySubChannel(ctx, 'sms', 'owner@v115.test');
      assert.match(verifiedMsg, /verified/i);

      // Idempotent dispatch
      const d1 = await dispatchSubChannelMessage(ctx, {
        tenantId: 'ten_primary',
        channelKey: 'sms',
        recipient: '+15550001111',
        body: 'Hello v1.1.5',
        idempotencyKey: 'idem-001',
      });
      const d2 = await dispatchSubChannelMessage(ctx, {
        tenantId: 'ten_primary',
        channelKey: 'sms',
        recipient: '+15550001111',
        body: 'Hello v1.1.5',
        idempotencyKey: 'idem-001',
      });
      assert.equal(d1.status, 'submitted');
      assert.equal(d1.deduplicated, false);
      assert.equal(d2.deduplicated, true);
      assert.equal(sendCount, 1);
    } finally {
      await new Promise<void>((r) => gwServer.close(() => r()));
    }

    // JobsAndCacheService fails unregistered job types instead of falsely completing
    const jobsSvc = new JobsAndCacheService(() => ctx.dbManager.get());
    await jobsSvc.enqueue({ jobType: 'unregistered_custom_job', tenantId: 'ten_primary' });
    const batch = await jobsSvc.processNextBatch(5);
    assert.equal(batch.failed, 1);

    // 4. Phase 6: Signed download URL & storage reconciliation
    const uploaded = await ctx.media.uploadMedia({
      tenantId: 'ten_primary',
      ownerEmail: 'owner@v115.test',
      originalName: 'invoice-doc.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello storage'),
    });
    const tok = signStorageDownloadToken(ctx, uploaded.file_id, 'ten_primary', 120);
    const signedRes = await app.inject({ method: 'GET', url: `/media/signed/${uploaded.file_id}?token=${encodeURIComponent(tok)}` });
    assert.equal(signedRes.statusCode, 200);
    assert.equal(signedRes.body, 'hello storage');

    const recon = await reconcileTenantStorage(ctx, 'ten_primary');
    assert.equal(recon.total, 1);
    assert.equal(recon.verified, 1);
    assert.equal(recon.missing, 0);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
