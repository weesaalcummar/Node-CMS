import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';

test('Confirmation dialog, storage removal lock, and Audit Center templates are wired properly', () => {
  const js = fs.readFileSync(path.join(process.cwd(), 'public/assets/js/cms.js'), 'utf8');
  assert.equal(js.includes('showBhConfirmDialog'), true);
  assert.equal(js.includes('aria-modal'), true);
  assert.equal(js.includes('cancelBtn.focus()'), true);
  assert.equal(js.includes("ev.key === 'Escape'"), true);

  const detail = fs.readFileSync(path.join(process.cwd(), 'views/modules/detail.njk'), 'utf8');
  assert.equal(detail.includes('{% if not mod.removal_unlocked %}disabled aria-disabled="true"'), true);

  const auditNjk = fs.readFileSync(path.join(process.cwd(), 'views/enterprise/audit.njk'), 'utf8');
  assert.equal(auditNjk.includes('/super-admin/audit/export'), true);
  assert.equal(auditNjk.includes('name="event_type"'), true);
  assert.equal(auditNjk.includes('name="per_page"'), true);
  assert.equal(auditNjk.includes('name="from"'), true);
  assert.equal(auditNjk.includes('name="to"'), true);

  const modRoutes = fs.readFileSync(path.join(process.cwd(), 'src/enterprise/routes-modules.ts'), 'utf8');
  for (const evt of [
    'search.entry_indexed',
    'search.entry_deleted',
    'search.index_rebuilt',
    'media.asset_registered',
    'media.webp_prepared',
    'media.asset_deleted',
  ]) {
    assert.equal(modRoutes.includes(evt), true, `Missing audit event ${evt}`);
  }
});

test('Audit Center filtering, pagination, and CSV formula-injection protection work end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v116-p3-'));
  const prevSqlite = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  try {
    const { app, ctx } = await createCmsApp({ appRoot: dir, releaseDir: process.cwd(), consoleLogging: false });
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'P3 Test', siteUrl: 'http://127.0.0.1:3000', adminPath: '/super-admin', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@test.local', password: 'StrongPassword!1', confirmPassword: 'StrongPassword!1' },
      organization: { name: 'P3Org', slug: 'p3-org', contactEmail: 'org@test.local', country: 'US', timezone: 'UTC' },
      updateSecurity: { skip: true },
    });

    const db = ctx.dbManager.get();
    const adminRow = await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = 'owner@test.local' LIMIT 1`);
    const sess = await ctx.sessions.create({ adminId: adminRow.rows[0]!.id, ipAddress: '127.0.0.1', userAgent: 'TestAgent' });
    const cookie = `bh_cms_session=${sess.rawToken}`;

    // Log a formula-injection payload to verify CSV neutralization
    await ctx.audit.log({
      eventType: 'search.entry_indexed',
      actorEmail: 'owner@test.local',
      ipAddress: '127.0.0.1',
      summary: '=CMD|\' /C calc\'!A0',
    });

    // Unauthenticated export is rejected
    const unauth = await app.inject({ method: 'GET', url: '/super-admin/audit/export' });
    assert.equal(unauth.statusCode >= 300 && unauth.statusCode < 405, true);

    // Filtered audit page renders cleanly with pagination
    const pageRes = await app.inject({
      method: 'GET',
      url: '/super-admin/audit?event_type=search.entry_indexed&per_page=10',
      headers: { cookie },
    });
    assert.equal(pageRes.statusCode, 200);
    assert.equal(pageRes.body.includes('search.entry_indexed'), true);

    // CSV export neutralizes leading '=' with single quote
    const csvRes = await app.inject({
      method: 'GET',
      url: '/super-admin/audit/export?event_type=search.entry_indexed',
      headers: { cookie },
    });
    assert.equal(csvRes.statusCode, 200);
    assert.match(String(csvRes.headers['content-type'] || ''), /text\/csv/i);
    assert.equal(csvRes.body.includes(`"'=CMD|`), true, 'Formula cell must be prefixed with single quote');

    await app.close();
  } finally {
    if (prevSqlite === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevSqlite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
