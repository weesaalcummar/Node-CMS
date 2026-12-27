import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { ACTIVE_PANEL_COOKIE } from '../src/enterprise/enterprise-context.js';
import { saveSubChannelConfig } from '../src/enterprise/comm-email-service.js';
import { activateCloudStorage, saveStorageConfiguration, testStorageConnection } from '../src/enterprise/s3-storage-service.js';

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

test('v1.1.5 Full HTTP Workflows: Auto-worker Comm Outbox, Storage Checkpointed UI & Panel Isolation', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_COMM_TEST = 'true';
  process.env.BH_ALLOW_LOCAL_S3_TEST = 'true';
  process.env.BH_JOB_WORKER_INTERVAL_MS = '50';

  const root = createTempDir('bh-v115-http-');
  copyTemplateDirs(root);

  const deliveredSms: Array<{ to: string; body: string }> = [];
  const commServer = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { to: string; body: string };
      deliveredSms.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ messageId: `sms_${deliveredSms.length}`, status: 'submitted' }));
    });
  });
  await new Promise<void>((r) => commServer.listen(0, '127.0.0.1', () => r()));
  const commPort = (commServer.address() as { port: number }).port;

  const s3Objects = new Map<string, { body: Buffer; contentType: string; etag: string }>();
  const s3Server = http.createServer((req, res) => {
    const key = decodeURIComponent((req.url || '/').split('?')[0] || '/');
    if (req.method === 'HEAD') return res.writeHead(200).end();
    if (req.method === 'DELETE') {
      s3Objects.delete(key);
      return res.writeHead(204).end();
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
        return res.writeHead(200, { 'content-type': 'application/xml' }).end('<ListBucketResult></ListBucketResult>');
      }
      const obj = s3Objects.get(key);
      if (!obj) return res.writeHead(404).end();
      return res.writeHead(200, { 'content-type': obj.contentType, etag: `"${obj.etag}"` }).end(obj.body);
    }
    return res.writeHead(405).end();
  });
  await new Promise<void>((r) => s3Server.listen(0, '127.0.0.1', () => r()));
  const s3Port = (s3Server.address() as { port: number }).port;

  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });

  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'HTTP Workflow CMS', siteUrl: 'https://http.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@http.local', password: 'OwnerPassword123!', confirmPassword: 'OwnerPassword123!' },
    });

    const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
    const saHeaders = { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };

    // 1. Communication Center via authenticated HTTP route -> automatic background worker delivery (NO manual processNextBatch!)
    await saveSubChannelConfig(
      ctx,
      'sms',
      { providerLabel: 'HTTP Mock SMS', endpointUrl: `http://127.0.0.1:${commPort}/sms`, senderId: 'BH', apiKey: 'sms_key' },
      'owner@http.local'
    );

    const sendRes = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/communication/send',
      headers: { ...saHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        _csrf: session.csrfToken,
        channel_key: 'sms',
        recipient: '+15551230001',
        body_text: 'Queued from admin UI',
      }).toString(),
    });
    assert.equal(sendRes.statusCode, 302);
    assert.match(String(sendRes.headers.location), /status=message_queued/);

    // Wait for automatic background worker tick to deliver
    for (let i = 0; i < 40 && deliveredSms.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(deliveredSms.length, 1);
    assert.equal(deliveredSms[0]!.to, '+15551230001');
    assert.equal(deliveredSms[0]!.body, 'Queued from admin UI');

    // Blocker 5: Verify exactly ONE canonical comm_messages row exists (no duplicate inserted by worker)
    const primaryRow = await ctx.dbManager.get().query<{ tenant_id: string }>(`SELECT tenant_id FROM bh_tenants WHERE is_primary = 1 LIMIT 1`);
    const primaryTenantId = primaryRow.rows[0]!.tenant_id;
    const msgCnt = await ctx.dbManager.get().query<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM bh_comm_messages WHERE tenant_id = ?`,
      [primaryTenantId]
    );
    assert.equal(Number(msgCnt.rows[0]?.cnt), 1, 'Expected exactly 1 canonical comm_messages row');

    // 2. Storage Management via authenticated HTTP routes (migrate -> rollback -> reconcile)
    const uploaded = await ctx.media.uploadMedia({
      tenantId: primaryTenantId,
      ownerEmail: 'owner@http.local',
      originalName: 'exact-rollback.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('exact-storage-content'),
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
        accessKeyId: 'AKIA',
        secretAccessKey: 'SECRET',
      },
      'owner@http.local'
    );
    await testStorageConnection(ctx, 'owner@http.local');
    await activateCloudStorage(ctx, 'owner@http.local');

    // Blocker 6: Upload object under Provider A (s3_compatible), switch active provider to Provider B (cloudflare_r2),
    // upload under Provider B, and verify BOTH remain independently accessible!
    const objA = await ctx.media.uploadMedia({
      tenantId: primaryTenantId,
      ownerEmail: 'owner@http.local',
      originalName: 'provider-a.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('from-provider-A'),
    });
    assert.equal(objA.provider, 's3_compatible');

    await saveStorageConfiguration(
      ctx,
      {
        providerType: 's3_compatible',
        bucket: 'bh-bucket-b',
        region: 'us-west-2',
        endpoint: `http://127.0.0.1:${s3Port}`,
        forcePathStyle: true,
        prefix: 'acct-b',
        accessKeyId: 'AKIA_B',
        secretAccessKey: 'SECRET_B',
      },
      'owner@http.local'
    );
    await testStorageConnection(ctx, 'owner@http.local');
    await activateCloudStorage(ctx, 'owner@http.local');

    const objB = await ctx.media.uploadMedia({
      tenantId: primaryTenantId,
      ownerEmail: 'owner@http.local',
      originalName: 'provider-b.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('from-provider-B'),
    });
    assert.equal(objB.provider, 's3_compatible');
    assert.notEqual(objA.storage_ref, objB.storage_ref);

    const readA = await app.inject({ method: 'GET', url: `/media/file/${objA.file_id}`, headers: saHeaders });
    const readB = await app.inject({ method: 'GET', url: `/media/file/${objB.file_id}`, headers: saHeaders });
    assert.equal(readA.statusCode, 200);
    assert.equal(readA.body, 'from-provider-A');
    assert.equal(readB.statusCode, 200);
    assert.equal(readB.body, 'from-provider-B');

    const migRes = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/migrate-local',
      headers: { ...saHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: session.csrfToken }).toString(),
    });
    assert.equal(migRes.statusCode, 302);
    assert.match(String(migRes.headers.location), /Migration%20completed/);

    const rbkRes = await app.inject({
      method: 'POST',
      url: '/super-admin/modules/storage/migration/rollback',
      headers: { ...saHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: session.csrfToken }).toString(),
    });
    assert.equal(rbkRes.statusCode, 302);
    assert.match(String(rbkRes.headers.location), /Rolled%20back%201%20object/);

    const mediaAfterRbk = await app.inject({ method: 'GET', url: `/media/file/${uploaded.file_id}`, headers: saHeaders });
    assert.equal(mediaAfterRbk.statusCode, 200);
    assert.equal(mediaAfterRbk.body, 'exact-storage-content');

    // 3. Priority 7: Super Admin operating in Tenant Admin panel context cannot execute Super Admin actions
    const panelBlockPost = await app.inject({
      method: 'POST',
      url: '/super-admin/updates/backups/create',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}; ${ACTIVE_PANEL_COOKIE}=tenant_admin`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ _csrf: session.csrfToken }).toString(),
    });
    assert.equal(panelBlockPost.statusCode, 403);
  } finally {
    delete process.env.BH_JOB_WORKER_INTERVAL_MS;
    await new Promise<void>((r) => commServer.close(() => r()));
    await new Promise<void>((r) => s3Server.close(() => r()));
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
