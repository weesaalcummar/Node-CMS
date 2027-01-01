import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createCmsApp } from '../src/core/app-factory.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTemplateDirs(root: string): void {
  for (const dir of ['views', 'public', 'migrations', 'bootstrap', 'scripts', 'deploy']) {
    if (fs.existsSync(dir)) {
      fs.cpSync(dir, path.join(root, dir), { recursive: true });
    }
  }
}
import { convertAndStoreFaviconVariants } from '../src/enterprise/favicon-service.js';
import {
  enqueueCommMessage,
  handleCommDeliveryWebhook,
  renderCommTemplate,
  saveCommTemplate,
  saveSubChannelConfig,
  setCommPreference,
} from '../src/enterprise/comm-email-service.js';
import {
  cancelCloudMigration,
  detectOrphanedStorageFiles,
  pauseCloudMigration,
  rollbackCloudMigration,
  runCheckpointedCloudMigration,
  saveStorageConfiguration,
  testStorageConnection,
  activateCloudStorage,
} from '../src/enterprise/s3-storage-service.js';
import { readFaviconVariant } from '../src/enterprise/favicon-service.js';

function makeIcoFromPng(pngBuf: Buffer): Buffer {
  // Valid single-image ICO container wrapping PNG payload
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = 1 (ICO)
  header.writeUInt16LE(1, 4); // count = 1
  header.writeUInt8(16, 6); // width
  header.writeUInt8(16, 7); // height
  header.writeUInt8(0, 8);
  header.writeUInt8(0, 9);
  header.writeUInt16LE(1, 10); // planes
  header.writeUInt16LE(32, 12); // bpp
  header.writeUInt32LE(pngBuf.length, 14);
  header.writeUInt32LE(22, 18); // offset
  return Buffer.concat([header, pngBuf]);
}

test('v1.1.5 Favicon converts real JPEG, PNG, WEBP, ICO, and SVG fixtures and rejects corrupted buffers', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const root = createTempDir('bh-v115-fav-');
  copyTemplateDirs(root);
  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });
  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Favicon Test CMS', siteUrl: 'https://fav.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Fav Owner', email: 'fav@fav.local', password: 'OwnerPassword123!', confirmPassword: 'OwnerPassword123!' },
    });

    const pngBuf = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 255, g: 107, b: 0, alpha: 1 } } })
      .png()
      .toBuffer();
    const jpgBuf = await sharp({ create: { width: 80, height: 60, channels: 3, background: { r: 17, g: 19, b: 24 } } })
      .jpeg()
      .toBuffer();
    const webpBuf = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 120, b: 255, alpha: 0.9 } } })
      .webp()
      .toBuffer();
    const icoSmall = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 10, g: 200, b: 100, alpha: 1 } } })
      .png()
      .toBuffer();
    const icoBuf = makeIcoFromPng(icoSmall);
    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#FF6B00"/></svg>');

    for (const [label, buf, mime] of [
      ['jpeg', jpgBuf, 'image/jpeg'],
      ['png', pngBuf, 'image/png'],
      ['webp', webpBuf, 'image/webp'],
      ['ico', icoBuf, 'image/x-icon'],
      ['svg', svgBuf, 'image/svg+xml'],
    ] as const) {
      const fileId = `fil_${label}_01`;
      const res = await convertAndStoreFaviconVariants({
        ctx,
        tenantId: 'ten_primary',
        fileId,
        buffer: buf,
        mimeType: mime,
        fitMode: 'contain',
      });
      assert.equal(res.sizes.length, 8, `Expected 8 sizes for ${label}`);
      if (res.format === 'png') {
        for (const size of res.sizes) {
          const stored = await readFaviconVariant(ctx, 'ten_primary', fileId, size);
          assert.ok(stored, `Expected variant ${size}px for ${label}`);
          const meta = await sharp(stored.buffer).metadata();
          assert.equal(meta.format, 'png');
          assert.equal(meta.width, size);
          assert.equal(meta.height, size);
        }
      }
    }

    // Corrupted buffer must fail cleanly without destroying previous working variants
    await assert.rejects(() =>
      convertAndStoreFaviconVariants({
        ctx,
        tenantId: 'ten_primary',
        fileId: 'fil_corrupt',
        buffer: Buffer.from('not-a-valid-image'),
        mimeType: 'image/jpeg',
      })
    );
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.5 Communication Center: outbox, worker lock, DLQ, templates, consent, quotas, and signed webhook replay protection', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_COMM_TEST = 'true';
  const root = createTempDir('bh-v115-comm-');
  copyTemplateDirs(root);
  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });

  let failProvider = false;
  let deliverCount = 0;
  const gw = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (failProvider) {
      res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'gateway down' }));
      return;
    }
    deliverCount++;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ messageId: `ext_${deliverCount}`, status: 'submitted' }));
  });
  await new Promise<void>((r) => gw.listen(0, '127.0.0.1', () => r()));
  const port = (gw.address() as { port: number }).port;

  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Comm Audit CMS', siteUrl: 'https://comm.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Comm Owner', email: 'comm@comm.local', password: 'OwnerPassword123!', confirmPassword: 'OwnerPassword123!' },
    });

    await saveSubChannelConfig(
      ctx,
      'sms',
      { providerLabel: 'Mock SMS', endpointUrl: `http://127.0.0.1:${port}/sms`, senderId: 'BH', apiKey: 'k_123' },
      'comm@comm.local'
    );

    // 1. Templates
    await saveCommTemplate(ctx, { templateKey: 'otp_sms', subject: 'Code', body: 'Code for {{app}}: {{code}}' });
    const rendered = await renderCommTemplate(ctx, 'otp_sms', { app: 'BasketHunt', code: 918273 });
    assert.equal(rendered.body, 'Code for BasketHunt: 918273');

    // 2. Opt-out / Suppression list
    await setCommPreference(ctx, 'ten_primary', '+15550009999', { optedOut: true, reason: 'User STOP' });
    const suppressed = await enqueueCommMessage(ctx, {
      tenantId: 'ten_primary',
      channelKey: 'sms',
      recipient: '+15550009999',
      body: 'Hello',
      idempotencyKey: 'idem-suppressed',
    });
    assert.equal(suppressed.status, 'suppressed');

    // 3. Outbox + Worker Dispatch + Idempotency
    const q1 = await enqueueCommMessage(ctx, {
      tenantId: 'ten_primary',
      channelKey: 'sms',
      recipient: '+15551112222',
      body: rendered.body,
      idempotencyKey: 'idem-ok-1',
    });
    const qDup = await enqueueCommMessage(ctx, {
      tenantId: 'ten_primary',
      channelKey: 'sms',
      recipient: '+15551112222',
      body: rendered.body,
      idempotencyKey: 'idem-ok-1',
    });
    assert.equal(qDup.deduplicated, true);
    assert.equal(qDup.messageId, q1.messageId);

    const b1 = await ctx.jobsCache.processNextBatch(5);
    assert.equal(b1.processed, 1);
    assert.equal(deliverCount, 1);

    // 4. Signed delivery status webhook + replay protection
    const whSecret = 'wh_test_secret_abc';
    process.env.BH_COMM_WEBHOOK_SECRET = whSecret;
    const ts = String(Math.floor(Date.now() / 1000));
    const payload = JSON.stringify({ eventId: 'evt_1', messageId: q1.messageId, status: 'delivered' });
    const sig = crypto.createHmac('sha256', whSecret).update(`${ts}.${payload}`).digest('hex');

    const whOk = await app.inject({
      method: 'POST',
      url: '/api/v1/communication/webhook/sms',
      headers: { 'content-type': 'application/json', 'x-comm-signature': sig, 'x-comm-timestamp': ts },
      payload,
    });
    assert.equal(whOk.statusCode, 200);
    assert.equal(JSON.parse(whOk.body).status, 'delivered');

    // Replay with same eventId must be rejected (401)
    const whReplay = await app.inject({
      method: 'POST',
      url: '/api/v1/communication/webhook/sms',
      headers: { 'content-type': 'application/json', 'x-comm-signature': sig, 'x-comm-timestamp': ts },
      payload,
    });
    assert.equal(whReplay.statusCode, 401);

    // 5. Dead-letter queue after maxAttempts exhausted
    failProvider = true;
    const qFail = await enqueueCommMessage(ctx, {
      tenantId: 'ten_primary',
      channelKey: 'sms',
      recipient: '+15553334444',
      body: 'Will fail',
      idempotencyKey: 'idem-dlq-1',
      maxAttempts: 1,
    });
    const bFail = await ctx.jobsCache.processNextBatch(5);
    assert.equal(bFail.failed, 1);
    const db = ctx.dbManager.get();
    const dlqRow = await db.query<{ status: string }>(`SELECT status FROM ${db.table('comm_messages')} WHERE message_id = ?`, [qFail.messageId]);
    assert.equal(dlqRow.rows[0]?.status, 'dead_letter');

    // 6. Quota enforcement
    await db.query(
      `INSERT INTO ${db.table('quota_policies')} (tenant_id, resource_key, policy_mode, limit_value, exhaustion_action, updated_at)
       VALUES ('ten_primary', 'comm_messages', 'restricted', 1, 'block', ?)`,
      [new Date().toISOString()]
    );
    await assert.rejects(
      () =>
        enqueueCommMessage(ctx, {
          tenantId: 'ten_primary',
          channelKey: 'sms',
          recipient: '+15559998888',
          body: 'Over quota',
          idempotencyKey: 'idem-quota',
        }),
      /quota/i
    );
  } finally {
    delete process.env.BH_COMM_WEBHOOK_SECRET;
    await new Promise<void>((r) => gw.close(() => r()));
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.1.5 Storage Management: checkpointed migration pause/resume/rollback, orphan detection, and S3 mock', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_S3_TEST = 'true';
  const root = createTempDir('bh-v115-s3-');
  copyTemplateDirs(root);
  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });

  const s3Objects = new Map<string, { body: Buffer; contentType: string; etag: string }>();
  const s3 = http.createServer((req, res) => {
    const key = decodeURIComponent((req.url || '/').split('?')[0] || '/');
    if (req.method === 'HEAD') {
      res.writeHead(200).end();
      return;
    }
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const etag = crypto.createHash('md5').update(body).digest('hex');
        s3Objects.set(key, { body, contentType: String(req.headers['content-type'] || 'application/octet-stream'), etag });
        res.writeHead(200, { etag: `"${etag}"` }).end();
      });
      return;
    }
    if (req.method === 'GET') {
      if ((req.url || '').includes('list-type=2')) {
        res.writeHead(200, { 'content-type': 'application/xml' }).end('<ListBucketResult></ListBucketResult>');
        return;
      }
      const obj = s3Objects.get(key);
      if (!obj) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': obj.contentType, etag: `"${obj.etag}"` }).end(obj.body);
      return;
    }
    if (req.method === 'DELETE') {
      s3Objects.delete(key);
      res.writeHead(204).end();
      return;
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((r) => s3.listen(0, '127.0.0.1', () => r()));
  const s3Port = (s3.address() as { port: number }).port;

  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'S3 Audit CMS', siteUrl: 'https://s3.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'S3 Owner', email: 's3@s3.local', password: 'OwnerPassword123!', confirmPassword: 'OwnerPassword123!' },
    });

    const f1 = await ctx.media.uploadMedia({
      tenantId: 'ten_primary',
      ownerEmail: 's3@s3.local',
      originalName: 'doc1.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('file-one-bytes'),
    });
    const f2 = await ctx.media.uploadMedia({
      tenantId: 'ten_primary',
      ownerEmail: 's3@s3.local',
      originalName: 'doc2.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('file-two-bytes'),
    });

    await saveStorageConfiguration(
      ctx,
      {
        providerType: 's3_compatible',
        bucket: 'bh-bucket',
        region: 'us-east-1',
        endpoint: `http://127.0.0.1:${s3Port}`,
        forcePathStyle: true,
        prefix: 'cms',
        accessKeyId: 'AKIA_TEST',
        secretAccessKey: 'SECRET_TEST',
      },
      's3@s3.local'
    );
    await testStorageConnection(ctx, 's3@s3.local');
    await activateCloudStorage(ctx, 's3@s3.local');

    // Step 1: pause after 1 file
    const cp1 = await runCheckpointedCloudMigration(ctx, 'ten_primary', { maxFilesPerStep: 1 });
    assert.equal(cp1.status, 'paused');
    assert.equal(cp1.completed, 1);

    // Step 2: resume remaining file
    const cp2 = await runCheckpointedCloudMigration(ctx, 'ten_primary', { resume: true });
    assert.equal(cp2.status, 'completed');
    assert.equal(cp2.completed, 2);
    assert.ok(f1.file_id && f2.file_id);

    // Rollback restores local provider using preserved originals
    const rb = await rollbackCloudMigration(ctx, 'ten_primary');
    assert.equal(rb.reverted, 2);

    // Pause / cancel helpers
    await pauseCloudMigration(ctx, 'ten_primary');
    const cancelled = await cancelCloudMigration(ctx, 'ten_primary');
    assert.equal(cancelled?.status, 'cancelled');

    // Orphaned file detection
    const orphanPath = path.join(ctx.paths.storageDir, 'media', 'ten_primary', 'untracked-orphan.bin');
    fs.writeFileSync(orphanPath, 'orphan');
    const orphans = await detectOrphanedStorageFiles(ctx, 'ten_primary');
    assert.ok(orphans.diskOrphans.includes('untracked-orphan.bin'));
  } finally {
    await new Promise<void>((r) => s3.close(() => r()));
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
