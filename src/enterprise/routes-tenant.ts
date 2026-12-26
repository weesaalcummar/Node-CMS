import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import type { AppContext } from '../core/app-context.js';
import { PRODUCT_NAME } from '../core/constants.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp } from '../middleware/security.js';
import { assertTenantAccess, buildEnterpriseViewData } from './enterprise-context.js';
import { isValidCidrOrIp } from './ip-policy.js';
import { requirePermission } from './rbac-service.js';

/**
 * Isolated Tenant Administrator / Application Admin panel.
 * Every view and mutation is strictly scoped & verified against activeTenant.tenant_id.
 */
export function registerTenantAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  const renderTenantSection = async (
    req: FastifyRequest,
    reply: FastifyReply,
    section: string,
    activeNav: string,
    title: string
  ) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;

    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).view('errors/error.njk', {
        title: 'Access Denied',
        statusCode: 403,
        message: 'You are not authorized to access this tenant workspace.',
      });
    }

    const db = ctx.dbManager.get();

    // Enforce tenant IP policy (fail closed on policy evaluation error, PDF Sec 14.2)
    const ipEval = await ctx.ipPolicy.evaluate(tenantId, 'app_central_cms', getClientIp(req));
    if (!ipEval.allowed && session.role !== 'super_admin') {
      return reply.code(403).view('errors/error.njk', {
        title: 'Access Restricted',
        statusCode: 403,
        message: 'Access to this protected application resource is restricted by IP security policy.',
      });
    }

    const [usersRes, themesRes, rulesRes, quotasRes, entsRes, usageRes, auditsRes] = await Promise.all([
      db.query(
        `SELECT a.id, a.full_name, a.email, a.status, tm.role_slug
           FROM ${db.table('tenant_memberships')} tm
           JOIN ${db.table('administrators')} a ON a.id = tm.admin_id
          WHERE tm.tenant_id = ?
          ORDER BY a.id ASC`,
        [tenantId]
      ),
      db.query(`SELECT slug, name, version FROM ${db.table('themes')} WHERE status = 'published' ORDER BY is_default DESC`),
      db.query(`SELECT * FROM ${db.table('ip_policies')} WHERE tenant_id = ? ORDER BY scope DESC, id ASC`, [tenantId]),
      db.query(`SELECT * FROM ${db.table('quota_policies')} WHERE tenant_id = ? ORDER BY resource_key ASC`, [tenantId]),
      db.query(`SELECT * FROM ${db.table('entitlements')} WHERE tenant_id = ? ORDER BY feature_key ASC`, [tenantId]),
      db.query<{ resource_key: string; total: number }>(
        `SELECT resource_key, SUM(amount) AS total FROM ${db.table('usage_events')} WHERE tenant_id = ? GROUP BY resource_key`,
        [tenantId]
      ),
      ctx.audit.listRecentForTenant(tenantId, 30),
    ]);

    const query = req.query as { status?: string; error?: string };
    const statusMessages: Record<string, string> = {
      saved: 'Settings saved.',
      asset_uploaded: 'Branding logo/icon updated.',
      asset_reset: 'Branding asset reset to default.',
      user_added: 'Tenant member provisioned with isolated scope.',
      rule_added: 'Tenant IP security rule added and cache invalidated.',
      rule_removed: 'Tenant IP security rule removed.',
    };
    return reply.view('enterprise/tenant-panel.njk', {
      title: `${title} · Application Admin · ${PRODUCT_NAME}`,
      activeNav,
      section,
      session,
      ...enterprise,
      tenantUsers: usersRes.rows,
      themes: themesRes.rows,
      ipRules: rulesRes.rows,
      quotas: quotasRes.rows,
      entitlements: entsRes.rows,
      usageTotals: Object.fromEntries(usageRes.rows.map((u) => [u.resource_key, Number(u.total || 0)])),
      auditLogs: auditsRes,
      notice: query.status ? (statusMessages[query.status] || 'Changes saved.') : null,
      error: query.error || null,
    });
  };

  app.get('/tenant', (req, reply) => renderTenantSection(req, reply, 'dashboard', 'tenant-dashboard', 'Tenant Dashboard'));
  app.get('/tenant/application', (req, reply) => renderTenantSection(req, reply, 'application', 'tenant-app', 'Application Workspace'));
  app.get('/tenant/users', (req, reply) => renderTenantSection(req, reply, 'users', 'tenant-users', 'Users and Roles'));
  app.get('/tenant/branding', (req, reply) => renderTenantSection(req, reply, 'branding', 'tenant-branding', 'Theme and Branding'));
  app.get('/tenant/ip-security', (req, reply) => renderTenantSection(req, reply, 'ip', 'tenant-ip', 'IP Security'));
  app.get('/tenant/usage', (req, reply) => renderTenantSection(req, reply, 'usage', 'tenant-usage', 'Usage and Entitlements'));
  app.get('/tenant/audit', (req, reply) => renderTenantSection(req, reply, 'audit', 'tenant-audit', 'Audit History'));
  app.get('/tenant/settings', (req, reply) => renderTenantSection(req, reply, 'settings', 'tenant-settings', 'Application Settings'));

  // Provision a tenant-scoped member (never grants super_admin)
  app.post('/tenant/users/create', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:users:manage', tenantId))) {
      return;
    }

    const body = (req.body || {}) as Record<string, string>;
    const fullName = String(body.full_name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const requestedRole = String(body.role_slug || 'app_admin').trim();
    const dbCheck = ctx.dbManager.get();
    const roleCheck = await dbCheck.query<{ slug: string; scope: string }>(
      `SELECT slug, scope FROM ${dbCheck.table('roles')} WHERE slug = ? AND scope = 'tenant' LIMIT 1`,
      [requestedRole]
    );
    const safeRole = roleCheck.rows[0]?.slug || 'app_admin';

    if (fullName.length < 2 || !email.includes('@')) {
      return reply.redirect('/tenant/users?error=' + encodeURIComponent('Provide a valid full name and email address.'));
    }
    const pwdCheck = validatePasswordStrength(password);
    if (!pwdCheck.valid) {
      return reply.redirect('/tenant/users?error=' + encodeURIComponent(pwdCheck.message || 'Weak password.'));
    }

    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    const existing = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`,
      [email]
    );
    let adminId: number;
    if (existing.rows[0]) {
      adminId = existing.rows[0].id;
    } else {
      const hash = await hashPassword(password);
      await db.query(
        `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
        [fullName, email, hash, safeRole, now, now]
      );
      const created = await db.query<{ id: number }>(
        `SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`,
        [email]
      );
      adminId = created.rows[0]!.id;
    }

    const memExists = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('tenant_memberships')} WHERE tenant_id = ? AND admin_id = ? LIMIT 1`,
      [tenantId, adminId]
    );
    if (memExists.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
         VALUES (?, ?, ?, 'active', ?)`,
        [tenantId, adminId, safeRole, now]
      );
    }

    await ctx.audit.log({
      eventType: 'tenant.user_added',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Assigned ${email} (${safeRole}) to tenant ${enterprise.activeTenant.name}`,
    });
    return reply.redirect('/tenant/users?status=user_added');
  });

  // Tenant-scoped IP security rule creation & deletion
  app.post('/tenant/ip-security/rules', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const body = (req.body || {}) as Record<string, string>;
    const cidr = String(body.cidr_rule || '').trim();
    const action = body.action === 'deny' ? 'deny' : 'allow';
    const scope = body.scope === 'application' ? 'application' : 'tenant';
    if (!isValidCidrOrIp(cidr)) {
      return reply.redirect('/tenant/ip-security?error=' + encodeURIComponent('Enter a valid IPv4, IPv6, or CIDR range.'));
    }

    const db = ctx.dbManager.get();
    await db.query(
      `INSERT INTO ${db.table('ip_policies')} (policy_id, tenant_id, app_id, scope, action, cidr_rule, label, enabled, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [`ip_${crypto.randomBytes(6).toString('hex')}`, tenantId, scope === 'application' ? 'app_central_cms' : null, scope, action, cidr, String(body.label || '').slice(0, 120) || null, session.email, new Date().toISOString()]
    );
    ctx.ipPolicy.invalidateTenant(tenantId);
    await ctx.audit.log({
      eventType: 'ip_policy.added',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Added tenant ${scope} ${action} IP rule ${cidr}`,
    });
    return reply.redirect('/tenant/ip-security?status=rule_added');
  });

  app.post('/tenant/ip-security/rules/:policyId/delete', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'tenant_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    if (!(await requirePermission(req, reply, ctx, 'tenant:ip:manage', tenantId))) {
      return;
    }

    const { policyId } = req.params as { policyId: string };
    const db = ctx.dbManager.get();
    await db.query(
      `DELETE FROM ${db.table('ip_policies')} WHERE policy_id = ? AND tenant_id = ?`,
      [policyId, tenantId]
    );
    ctx.ipPolicy.invalidateTenant(tenantId);
    await ctx.audit.log({
      eventType: 'ip_policy.removed',
      tenantId,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Removed IP rule ${policyId}`,
    });
    return reply.redirect('/tenant/ip-security?status=rule_removed');
  });
}
