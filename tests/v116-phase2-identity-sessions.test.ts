import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { parseUserAgentSummary } from '../src/auth/session.js';
import { assignUserRoleAndTenant } from '../src/enterprise/rbac-service.js';

test('parseUserAgentSummary identifies browser and OS cleanly', () => {
  assert.equal(parseUserAgentSummary('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'), 'Chrome · macOS');
  assert.equal(parseUserAgentSummary('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0'), 'Firefox · Windows');
  assert.equal(parseUserAgentSummary('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'), 'Safari · iOS');
  assert.equal(parseUserAgentSummary(''), 'Unknown device');
});

test('Phase 2 templates default to least-privilege roles and display MFA/session controls', () => {
  const sec = fs.readFileSync(path.join(process.cwd(), 'views/enterprise/security.njk'), 'utf8');
  assert.equal(sec.includes('<option value="" disabled selected>Select a role...</option>'), true);
  assert.equal(sec.includes('confirm_super_admin'), true);
  assert.equal(sec.includes('/revoke-sessions'), true);
  assert.equal(sec.includes('u.mfa_enabled'), true);

  const tenant = fs.readFileSync(path.join(process.cwd(), 'views/enterprise/tenant-panel.njk'), 'utf8');
  assert.equal(tenant.includes('<option value="viewer" selected>Auditor / Viewer (Read-only)</option>'), true);

  const profile = fs.readFileSync(path.join(process.cwd(), 'views/dashboard/profile.njk'), 'utf8');
  assert.equal(profile.includes('Security recommendation:'), true);
  assert.equal(profile.includes('deviceSummary'), true);
  assert.equal(profile.includes('/sessions/{{ s.idHashPrefix }}/revoke'), true);
});

test('Last active Super Admin protection, role restrictions, and individual session revocation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v116-p2-'));
  const prevSqlite = process.env.BH_ALLOW_SQLITE_TEST;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  try {
    const { app, ctx } = await createCmsApp({ appRoot: dir, consoleLogging: false });
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'P2 Test', siteUrl: 'http://127.0.0.1:3000', adminPath: '/super-admin', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@test.local', password: 'StrongPassword!1', confirmPassword: 'StrongPassword!1' },
      organization: { name: 'P2Org', slug: 'p2-org', contactEmail: 'org@test.local', country: 'US', timezone: 'UTC' },
      updateSecurity: { skip: true },
    });

    const db = ctx.dbManager.get();
    const adminRow = await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = 'owner@test.local' LIMIT 1`);
    const adminId = adminRow.rows[0]!.id;

    // Cannot demote last active super_admin
    const demoteRes = await assignUserRoleAndTenant(ctx, {
      userId: adminId,
      roleSlug: 'viewer',
      actorRole: 'super_admin',
      actorEmail: 'owner@test.local',
    });
    assert.equal(demoteRes.ok, false);
    if (!demoteRes.ok) assert.match(demoteRes.error, /last active Super Administrator/i);

    // Tenant admin cannot grant super_admin
    const escRes = await assignUserRoleAndTenant(ctx, {
      userId: adminId,
      roleSlug: 'super_admin',
      actorRole: 'tenant_admin',
      actorEmail: 'ta@test.local',
    });
    assert.equal(escRes.ok, false);

    // Individual session revocation keeps current session alive and invalidates target
    const s1 = await ctx.sessions.create({ adminId, ipAddress: '127.0.0.1', userAgent: 'Chrome/131 Mac OS X' });
    const s2 = await ctx.sessions.create({ adminId, ipAddress: '10.0.0.5', userAgent: 'Firefox/132 Windows' });
    const listed = await ctx.sessions.listForAdmin(adminId, s1.sessionIdHash);
    assert.equal(listed.length, 2);
    const target = listed.find((s) => !s.isCurrent)!;
    assert.equal(target.deviceSummary, 'Firefox · Windows');

    await ctx.sessions.revokeByHash(target.fullHash);
    assert.equal(await ctx.sessions.validate(s2.rawToken), null);
    assert.ok(await ctx.sessions.validate(s1.rawToken));

    await app.close();
  } finally {
    if (prevSqlite === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevSqlite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
