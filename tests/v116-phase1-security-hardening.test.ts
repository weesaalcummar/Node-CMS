import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  IpPolicyService,
  isValidCidrRange,
  isValidStaticIp,
  parseIpRuleInput,
} from '../src/enterprise/ip-policy.js';
import { createCmsApp } from '../src/core/app-factory.js';

test('IP Security: invalid IPv4/IPv6/CIDR addresses are strictly rejected and never return ALLOWED', async () => {
  const invalidIps = [
    '',
    '   ',
    '999.999.999.999',
    '256.1.1.1',
    '1.2.3',
    '1.2.3.4.5',
    '999.999.999.999:80',
    'not-an-ip',
    '2001:db8:::1',
    '10.0.0.1/24',
  ];

  for (const bad of invalidIps) {
    assert.equal(isValidStaticIp(bad), false, `Expected isValidStaticIp("${bad}") to be false`);
    const parsed = parseIpRuleInput('static_ip', bad);
    assert.equal(parsed.valid, false, `Expected parseIpRuleInput(static_ip, "${bad}") to fail`);
  }

  const invalidCidrs = ['10.0.0.0/33', '10.0.0.0/-1', '2001:db8::/129', '999.999.999.999/24', '10.0.0.1', '10.0.0.0/abc'];
  for (const bad of invalidCidrs) {
    assert.equal(isValidCidrRange(bad), false, `Expected isValidCidrRange("${bad}") to be false`);
  }

  // Even when NO policies exist, evaluate() must NEVER allow malformed IPs
  const fakeDb = {
    table: (t: string) => `bh_${t}`,
    query: async () => ({ rows: [], affectedRows: 0 }),
  };
  const service = new IpPolicyService(() => fakeDb as never);

  for (const bad of ['999.999.999.999', 'not-an-ip', '256.0.0.1', '', '999.999.999.999:443']) {
    const res = await service.evaluate('tn_test', 'app_test', bad);
    assert.equal(res.allowed, false, `evaluate("${bad}") MUST return allowed=false`);
    assert.match(res.reason, /Invalid IP address/i);
  }

  // Valid IPv4 and IPv6 still succeed when no restrictive policies exist
  assert.equal((await service.evaluate('tn_test', 'app_test', '203.0.113.10')).allowed, true);
  assert.equal((await service.evaluate('tn_test', 'app_test', '2001:db8::1')).allowed, true);
  assert.equal((await service.evaluate('tn_test', 'app_test', '::ffff:192.0.2.1')).allowed, true);
});

test('Secret Fields: Show/Hide toggle enhancer exists and secret inputs are not prepopulated', () => {
  const js = fs.readFileSync(path.join(process.cwd(), 'public/assets/js/cms.js'), 'utf8');
  const css = fs.readFileSync(path.join(process.cwd(), 'public/assets/css/baskethunt.css'), 'utf8');
  assert.equal(js.includes('enhanceSecretInputs'), true);
  assert.equal(js.includes("aria-pressed"), true);
  assert.equal(js.includes('htmx:afterSwap'), true);
  assert.equal(css.includes('.bh-secret-wrap'), true);
  assert.equal(css.includes('.bh-secret-toggle'), true);

  const detail = fs.readFileSync(path.join(process.cwd(), 'views/modules/detail.njk'), 'utf8');
  assert.equal(/name="(client_secret|secret_access_key|vision_api_key|ses_secret_access_key)"[^>]*value="/i.test(detail), false);
});

test('REST API Authorization: read-only tenant:app:read scope cannot mutate media, analytics, or storage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v116-sec-api-'));
  const prevSqlite = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  try {
    const { app, ctx } = await createCmsApp({ appRoot: dir, consoleLogging: false });
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Sec Test', siteUrl: 'http://127.0.0.1:3000', adminPath: '/super-admin', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@test.local', password: 'StrongPassword!1', confirmPassword: 'StrongPassword!1' },
      organization: { name: 'SecOrg', slug: 'sec-org', contactEmail: 'org@test.local', country: 'US', timezone: 'UTC' },
      updateSecurity: { skip: true },
    });

    const db = ctx.dbManager.get();
    const tRow = await db.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${db.table('tenants')} LIMIT 1`);
    const tenantId = tRow.rows[0]!.tenant_id;

    // Verify api_operations docs are synchronized with actual write/delete enforcement
    const ops = await db.query<{ operation_id: string; permission_code: string }>(
      `SELECT operation_id, permission_code FROM ${db.table('api_operations')}
       WHERE operation_id IN ('cms.media.upload', 'cms.media.update', 'cms.media.delete', 'cms.analytics.ingest')`
    );
    const opMap = new Map(ops.rows.map((r: { operation_id: string; permission_code: string }) => [r.operation_id, r.permission_code]));
    assert.equal(opMap.get('cms.media.upload'), 'media:write');
    assert.equal(opMap.get('cms.media.update'), 'media:write');
    assert.equal(opMap.get('cms.media.delete'), 'media:delete');
    assert.equal(opMap.get('cms.analytics.ingest'), 'analytics:write');

    // Create a read-only API key with ONLY tenant:app:read
    const readKey = `bh_ro_${crypto.randomBytes(16).toString('hex')}`;
    const readHash = crypto.createHash('sha256').update(readKey).digest('hex');
    await db.query(
      `INSERT INTO ${db.table('api_keys')} (key_id, tenant_id, name, key_prefix, key_hash, scopes_json, status, created_by, created_at)
       VALUES (?, ?, 'Read Only Key', 'bh_ro_', ?, ?, 'active', 'test', ?)`,
      [`key_${crypto.randomBytes(4).toString('hex')}`, tenantId, readHash, JSON.stringify(['tenant:app:read']), new Date().toISOString()]
    );

    const authHeaders = { authorization: `Bearer ${readKey}` };

    // GET /api/v1/media allowed for read-only key
    const getRes = await app.inject({ method: 'GET', url: '/api/v1/media', headers: authHeaders });
    assert.equal(getRes.statusCode, 200);

    // Mutations strictly rejected (403) for read-only key
    const patchRes = await app.inject({ method: 'PATCH', url: '/api/v1/media/nonexistent', headers: authHeaders, payload: { title: 'Hacked' } });
    assert.equal(patchRes.statusCode, 403);

    const delRes = await app.inject({ method: 'DELETE', url: '/api/v1/media/nonexistent', headers: authHeaders });
    assert.equal(delRes.statusCode, 403);

    const uploadRes = await app.inject({ method: 'POST', url: '/api/v1/media/upload', headers: authHeaders });
    assert.equal(uploadRes.statusCode, 403);

    const analyticsRes = await app.inject({ method: 'POST', url: '/api/v1/analytics/events', headers: authHeaders, payload: { event_name: 'test_evt' } });
    assert.equal(analyticsRes.statusCode, 403);

    const reconcileRes = await app.inject({ method: 'POST', url: '/api/v1/storage/reconcile', headers: authHeaders });
    assert.equal(reconcileRes.statusCode, 403);

    await app.close();
  } finally {
    if (prevSqlite === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevSqlite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
