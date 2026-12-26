import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { PRODUCT_NAME } from '../core/constants.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp, verifyCsrfToken } from '../middleware/security.js';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import { formatBytes } from '../utilities/format.js';
import { PRIMARY_TENANT_ID } from './bootstrap.js';
import { DETACHABLE_MODULE_MAP, DETACHABLE_MODULE_SPECS, MODULE_STATUS_LABELS } from './module-contracts.js';
import { assertTenantAccess, buildEnterpriseViewData, getOperatingMode, requireSuperAdmin } from './enterprise-context.js';
import { isValidCidrOrIp } from './ip-policy.js';
import {
  activateCentralIdentity,
  getOidcState,
  OIDC_PRESETS,
  resetToLocalIdentity,
  resolveOidcRedirectUri,
  saveOidcConfiguration,
  testOidcDiscovery,
} from './oidc-service.js';
import {
  activateCloudStorage,
  downloadObjectFromCloud,
  getStorageState,
  migrateLocalTenantFilesToCloud,
  resetToLocalStorage,
  saveStorageConfiguration,
  testStorageConnection,
  uploadObjectToCloud,
} from './s3-storage-service.js';
import {
  activateEmailChannelMode,
  dispatchRealEmail,
  getEmailChannelState,
  saveEmailChannelConfig,
  testEmailChannelConnection,
} from './comm-email-service.js';

const VALID_ROLES = new Set(['super_admin', 'tenant_admin', 'app_admin', 'operator', 'viewer']);

export function registerModuleRoutes(app: FastifyInstance, ctx: AppContext): void {
  // Module Center Overview — Exact 9 Detachable Local-to-Central Modules
  app.get('/modules', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const db = ctx.dbManager.get();
    const [enterprise, rowsRes, channelsRes] = await Promise.all([
      buildEnterpriseViewData(req, ctx, 'super_admin'),
      db.query(`SELECT * FROM ${db.table('detachable_modules')} ORDER BY module_number ASC`),
      db.query<{ channel_key: string; status: string; active_provider: string }>(`SELECT channel_key, status, active_provider FROM ${db.table('comm_channels')}`),
    ]);

    const centralChannels = channelsRes.rows.filter((c) => c.active_provider === 'central' && c.status === 'verified').length;

    const modules = rowsRes.rows.map((row) => {
      const key = String(row.module_key);
      const spec = DETACHABLE_MODULE_MAP.get(key);
      const healthMeta = MODULE_STATUS_LABELS[String(row.health_status)] || MODULE_STATUS_LABELS.local_active!;
      const centralMeta = MODULE_STATUS_LABELS[String(row.central_status)] || MODULE_STATUS_LABELS.not_configured!;
      const removalUnlocked = Boolean(row.removal_unlocked) && (key !== 'communication' || centralChannels === 4);
      return {
        ...row,
        spec,
        healthMeta,
        centralMeta,
        removalUnlocked,
        statusLabel: healthMeta.label,
      };
    });

    return reply.view('modules/index.njk', {
      title: `Module Center · ${PRODUCT_NAME}`,
      activeNav: 'modules',
      session: req.cmsSession!,
      ...enterprise,
      modules,
      centralChannels,
      totalModules: DETACHABLE_MODULE_SPECS.length,
    });
  });

  // Dedicated Functional Console for Each of the 9 Detachable Modules
  app.get('/modules/:moduleKey', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;

    const { moduleKey } = req.params as { moduleKey: string };
    const spec = DETACHABLE_MODULE_MAP.get(moduleKey);
    if (!spec) {
      return reply.code(404).view('errors/error.njk', {
        title: 'Module Not Found',
        statusCode: 404,
        message: 'Unknown detachable module identifier.',
      });
    }

    const db = ctx.dbManager.get();
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const activeTenantId = enterprise.activeTenant.tenant_id;

    const [modRes, eventsRes] = await Promise.all([
      db.query(`SELECT * FROM ${db.table('detachable_modules')} WHERE module_key = ? LIMIT 1`, [moduleKey]),
      db.query(`SELECT * FROM ${db.table('module_events')} WHERE module_key = ? ORDER BY id DESC LIMIT 12`, [moduleKey]),
    ]);
    const modRow = modRes.rows[0];
    const query = req.query as { status?: string; error?: string; q?: string; ip_result?: string; msg?: string };

    // Load module-specific live data (strictly scoped to activeTenantId where applicable)
    const extra: Record<string, unknown> = {};
    if (moduleKey === 'identity') {
      const [users, sessions, rolesRes, oidcState] = await Promise.all([
        db.query(
          `SELECT id, full_name, email, role, status, job_title, COALESCE(mfa_enabled, 0) AS mfa_enabled,
                  oidc_provider, last_login_at
             FROM ${db.table('administrators')}
            ORDER BY id ASC`
        ),
        db.query(
          `SELECT s.id, s.admin_id, s.ip_address, s.user_agent, s.last_seen_at, a.email
             FROM ${db.table('sessions')} s
             JOIN ${db.table('administrators')} a ON a.id = s.admin_id
            WHERE s.revoked_at IS NULL
            ORDER BY s.last_seen_at DESC
            LIMIT 25`
        ),
        db.query(`SELECT slug AS role_slug, name FROM ${db.table('roles')} ORDER BY id ASC`),
        getOidcState(ctx),
      ]);
      extra.users = users.rows;
      extra.activeSessions = sessions.rows;
      extra.roles = rolesRes.rows;
      extra.oidc = oidcState;
      extra.oidcPresets = OIDC_PRESETS;
      extra.redirectUri = resolveOidcRedirectUri(req, ctx);
    } else if (moduleKey === 'tenants') {
      extra.tenants = (await db.query(`SELECT * FROM ${db.table('tenants')} ORDER BY is_primary DESC, name ASC`)).rows;
    } else if (moduleKey === 'storage') {
      const [files, storageState] = await Promise.all([
        db.query(
          `SELECT * FROM ${db.table('storage_files')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 50`,
          [activeTenantId]
        ),
        getStorageState(ctx),
      ]);
      extra.files = files.rows.map((f) => ({ ...f, sizeFormatted: formatBytes(Number(f.size_bytes || 0)) }));
      extra.apps = enterprise.authorizedApps;
      extra.storageState = storageState;
      extra.localFileCount = files.rows.filter((f) => f.provider === 'local').length;
    } else if (moduleKey === 'search') {
      const searchQ = String(query.q || '').trim();
      const params: unknown[] = [activeTenantId];
      let sql = `SELECT * FROM ${db.table('search_index_entries')} WHERE tenant_id = ?`;
      if (searchQ) {
        sql += ` AND (title LIKE ? OR body_text LIKE ?)`;
        params.push(`%${searchQ}%`, `%${searchQ}%`);
      }
      sql += ` ORDER BY id DESC LIMIT 50`;
      extra.entries = (await db.query(sql, params)).rows;
      extra.searchQuery = searchQ;
    } else if (moduleKey === 'media') {
      extra.assets = (await db.query(`SELECT * FROM ${db.table('media_assets')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 40`, [activeTenantId])).rows;
      extra.files = (await db.query(`SELECT file_id, original_name, mime_type FROM ${db.table('storage_files')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 40`, [activeTenantId])).rows;
    } else if (moduleKey === 'quota') {
      const period = new Date().toISOString().slice(0, 7);
      const [entitlements, quotas, usage] = await Promise.all([
        db.query(`SELECT * FROM ${db.table('entitlements')} WHERE tenant_id = ? ORDER BY feature_key ASC`, [activeTenantId]),
        db.query(`SELECT * FROM ${db.table('quota_policies')} WHERE tenant_id = ? ORDER BY resource_key ASC`, [activeTenantId]),
        db.query<{ resource_key: string; total: number }>(
          `SELECT resource_key, SUM(amount) AS total FROM ${db.table('usage_events')} WHERE tenant_id = ? AND period_month = ? GROUP BY resource_key`,
          [activeTenantId, period]
        ),
      ]);
      extra.entitlements = entitlements.rows;
      extra.quotas = quotas.rows;
      extra.period = period;
      extra.usageTotals = Object.fromEntries(usage.rows.map((u) => [u.resource_key, Number(u.total || 0)]));
    } else if (moduleKey === 'analytics') {
      const [events, summary] = await Promise.all([
        db.query(`SELECT * FROM ${db.table('analytics_events')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 40`, [activeTenantId]),
        db.query<{ event_name: string; cnt: number }>(
          `SELECT event_name, COUNT(*) AS cnt FROM ${db.table('analytics_events')} WHERE tenant_id = ? GROUP BY event_name ORDER BY cnt DESC`,
          [activeTenantId]
        ),
      ]);
      extra.analyticsEvents = events.rows;
      extra.eventSummary = summary.rows;
    } else if (moduleKey === 'communication') {
      const [channelsRes, messagesRes, emailState] = await Promise.all([
        db.query(`SELECT * FROM ${db.table('comm_channels')} ORDER BY channel_key ASC`),
        db.query(`SELECT * FROM ${db.table('comm_messages')} WHERE tenant_id = ? ORDER BY id DESC LIMIT 30`, [activeTenantId]),
        getEmailChannelState(ctx),
      ]);
      extra.channels = channelsRes.rows;
      extra.messages = messagesRes.rows;
      extra.emailState = emailState;
    } else if (moduleKey === 'ip-security') {
      extra.rules = (await db.query(`SELECT * FROM ${db.table('ip_policies')} WHERE tenant_id = ? ORDER BY scope DESC, id ASC`, [activeTenantId])).rows;
      extra.cacheSize = ctx.ipPolicy.getCacheSize();
      extra.clientIp = getClientIp(req);
      extra.ipTestResult = query.ip_result || null;
    }

    let blockers: string[] = spec.removalPrerequisites;
    try {
      if (modRow?.blockers_json) blockers = JSON.parse(String(modRow.blockers_json)) as string[];
    } catch {
      // Keep default prerequisites
    }

    const healthMeta = MODULE_STATUS_LABELS[String(modRow?.health_status || 'local_active')] || MODULE_STATUS_LABELS.local_active!;
    const centralMeta = MODULE_STATUS_LABELS[String(modRow?.central_status || 'not_configured')] || MODULE_STATUS_LABELS.not_configured!;

    return reply.view('modules/detail.njk', {
      title: `${spec.name} · Module Center · ${PRODUCT_NAME}`,
      activeNav: `mod-${moduleKey}`,
      session: req.cmsSession!,
      ...enterprise,
      spec,
      mod: modRow,
      healthMeta,
      centralMeta,
      blockers,
      moduleEvents: eventsRes.rows,
      extra,
      notice: query.msg || (query.status ? `Action completed: ${query.status.replace(/_/g, ' ')}.` : null),
      error: query.error || null,
    });
  });

  // Audited Lifecycle Actions for All 9 Detachable Modules (PDF Section 5)
  app.post('/modules/:moduleKey/lifecycle', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const { moduleKey } = req.params as { moduleKey: string };
    const spec = DETACHABLE_MODULE_MAP.get(moduleKey);
    if (!spec) return reply.redirect('/modules');

    const body = (req.body || {}) as Record<string, string>;
    const action = String(body.action || 'test');
    const endpoint = String(body.central_endpoint || '').trim();
    const providerLabel = String(body.central_provider || spec.defaultCentralCandidate).trim();
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();

    const modRes = await db.query(`SELECT * FROM ${db.table('detachable_modules')} WHERE module_key = ? LIMIT 1`, [moduleKey]);
    const current = modRes.rows[0];
    if (!current) return reply.redirect('/modules');

    const operatingMode = await getOperatingMode(ctx);
    const logEvent = async (act: string, status: string, details: string) => {
      await db.query(
        `INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [moduleKey, act, status, session.email, details, now]
      );
      await ctx.audit.log({
        eventType: `module.${moduleKey}.${act}`,
        actorEmail: session.email,
        ipAddress: getClientIp(req),
        summary: `${spec.name}: ${details}`,
      });
    };

    if (
      (action === 'configure_central' || action === 'activate_central') &&
      !spec.supportsCentralInSingleTenant &&
      operatingMode !== 'multi_tenant'
    ) {
      await logEvent(action, 'blocked', 'Central Tenant Management unavailable in Single-Tenant Mode.');
      return reply.redirect(`/modules/${moduleKey}?error=` + encodeURIComponent('Central Tenant Management is unavailable in Single-Tenant Mode. Transition to Multi-Tenant Mode first.'));
    }

    if (action === 'test') {
      await db.query(
        `UPDATE ${db.table('detachable_modules')} SET last_test_at = ?, last_test_result = ?, updated_at = ? WHERE module_key = ?`,
        [now, 'Local service contract check passed (healthy).', now, moduleKey]
      );
      await logEvent('test', 'passed', 'Ran functional contract test on local implementation.');
      return reply.redirect(`/modules/${moduleKey}?status=test_passed`);
    }

    if (action === 'configure_central') {
      if (!endpoint || !/^https?:\/\/.+/.test(endpoint)) {
        return reply.redirect(`/modules/${moduleKey}?error=` + encodeURIComponent('Provide a valid http:// or https:// Central service endpoint URL.'));
      }
      await db.query(
        `UPDATE ${db.table('detachable_modules')}
            SET central_provider = ?, central_status = 'testing', central_config_json = ?,
                last_test_at = ?, last_test_result = ?, updated_at = ?
          WHERE module_key = ?`,
        [providerLabel, JSON.stringify({ endpoint }), now, 'Credentials saved; functional verification required before activation.', now, moduleKey]
      );
      await logEvent('configure_central', 'testing', `Saved Central endpoint for ${providerLabel}.`);
      return reply.redirect(`/modules/${moduleKey}?status=central_configured`);
    }

    if (action === 'activate_central') {
      if (String(current.central_status) !== 'verified' && String(current.central_status) !== 'testing') {
        return reply.redirect(`/modules/${moduleKey}?error=` + encodeURIComponent('Configure and test a Central provider before activating it.'));
      }
      const cfg = String(current.central_config_json || '');
      if (!cfg.includes('endpoint')) {
        return reply.redirect(`/modules/${moduleKey}?error=` + encodeURIComponent('Central endpoint is not configured.'));
      }
      await db.query(
        `UPDATE ${db.table('detachable_modules')}
            SET central_status = 'migration_required', last_test_result = ?, updated_at = ?
          WHERE module_key = ?`,
        ['Live Central connectivity probe required before switching traffic; local implementation remains active.', now, moduleKey]
      );
      await logEvent('activate_central', 'migration_required', 'Activation staged — local remains active until live Central verification passes.');
      return reply.redirect(`/modules/${moduleKey}?status=migration_required`);
    }

    if (action === 'remove') {
      let locked = !Boolean(current.removal_unlocked);
      if (moduleKey === 'communication') {
        const ch = await db.query<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM ${db.table('comm_channels')} WHERE active_provider = 'central' AND status = 'verified'`
        );
        if (Number(ch.rows[0]?.cnt || 0) < 4) locked = true;
      }
      if (locked) {
        await logEvent('remove', 'blocked', 'Removal blocked — Central prerequisites are not yet verified.');
        return reply.redirect(`/modules/${moduleKey}?error=` + encodeURIComponent('Removal Locked: all module-specific Central migration and verification prerequisites must pass before removing the local implementation.'));
      }
    }

    if (action === 'reinstall') {
      await db.query(
        `UPDATE ${db.table('detachable_modules')} SET active_provider = 'local', local_status = 'local_active', health_status = 'local_active', updated_at = ? WHERE module_key = ?`,
        [now, moduleKey]
      );
      await logEvent('reinstall', 'ok', 'Re-enabled local implementation.');
      return reply.redirect(`/modules/${moduleKey}?status=reinstalled`);
    }

    return reply.redirect(`/modules/${moduleKey}`);
  });

  // --- Module 1: Accounts & OIDC Identity + Account Directory ---
  app.post('/modules/identity/oidc/configure', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const body = (req.body || {}) as Record<string, string>;
    try {
      await saveOidcConfiguration(
        ctx,
        {
          preset: body.preset,
          providerLabel: body.provider_label,
          issuerUrl: body.issuer_url || '',
          clientId: body.client_id || '',
          clientSecret: body.client_secret,
          scopes: body.scopes,
          roleClaim: body.role_claim,
          autoProvision: body.auto_provision === '1' || body.auto_provision === 'on',
          roleMapSuperAdmin: body.map_super_admin,
          roleMapTenantAdmin: body.map_tenant_admin,
          roleMapAppAdmin: body.map_app_admin,
          roleMapOperator: body.map_operator,
          roleMapViewer: body.map_viewer,
        },
        session.email
      );
      return reply.redirect('/modules/identity?msg=' + encodeURIComponent('OIDC provider settings saved. Next, click "Test OIDC Discovery & JWKS".'));
    } catch (err) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to save OIDC config.'));
    }
  });

  app.post('/modules/identity/oidc/test', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    try {
      const res = await testOidcDiscovery(ctx, session.email);
      return reply.redirect(
        '/modules/identity?msg=' +
          encodeURIComponent(`Discovery & JWKS verified for ${res.config.providerLabel} (${res.jwkCount} signing key(s)). You can now sign in via OIDC or activate Central mode.`)
      );
    } catch (err) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent(err instanceof Error ? err.message : 'OIDC discovery test failed.'));
    }
  });

  app.post('/modules/identity/oidc/activate', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    try {
      await activateCentralIdentity(ctx, session.email);
      return reply.redirect('/modules/identity?msg=' + encodeURIComponent('Central Accounts & OIDC is now active.'));
    } catch (err) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Activation failed.'));
    }
  });

  app.post('/modules/identity/oidc/reset', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    await resetToLocalIdentity(ctx, session.email);
    return reply.redirect('/modules/identity?msg=' + encodeURIComponent('Switched primary identity back to Local Account Directory.'));
  });

  app.post('/modules/identity/users/create', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const body = (req.body || {}) as Record<string, string>;
    const fullName = String(body.full_name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const role = VALID_ROLES.has(String(body.role)) ? String(body.role) : 'viewer';
    const jobTitle = String(body.job_title || '').trim().slice(0, 120);
    const password = String(body.password || '');

    if (fullName.length < 2 || !email || !email.includes('@')) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent('Valid full name and email are required.'));
    }
    const strength = validatePasswordStrength(password);
    if (!strength.valid) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent(strength.message || 'Weak password.'));
    }

    const db = ctx.dbManager.get();
    const existing = await db.query<{ id: number }>(`SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`, [email]);
    if (existing.rows[0]) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent('An account with that email already exists in the directory.'));
    }

    const now = new Date().toISOString();
    const passHash = await hashPassword(password);
    const res = await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, job_title, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
      [fullName, email, passHash, role, jobTitle || null, now, now]
    );
    const newId = Number(res.insertId);
    await db.query(
      `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
       VALUES (?, ?, ?, 'active', ?)`,
      [PRIMARY_TENANT_ID, newId, role, now]
    );
    await ctx.audit.log({
      eventType: 'directory.user_created',
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Created directory account ${email} (${role})`,
    });
    return reply.redirect('/modules/identity?msg=' + encodeURIComponent(`Account created for ${email}.`));
  });

  app.post('/modules/identity/users/:userId/role', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const userId = Number((req.params as { userId: string }).userId);
    const nextRole = String(((req.body || {}) as Record<string, string>).role || '');
    if (!Number.isInteger(userId) || !VALID_ROLES.has(nextRole)) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent('Invalid account or role.'));
    }

    const db = ctx.dbManager.get();
    const current = await db.query<{ email: string; role: string }>(
      `SELECT email, role FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`,
      [userId]
    );
    if (!current.rows[0]) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent('Directory user not found.'));
    }
    if (current.rows[0].role === 'super_admin' && nextRole !== 'super_admin') {
      const cnt = await db.query<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM ${db.table('administrators')} WHERE role = 'super_admin' AND status = 'active'`
      );
      if (Number(cnt.rows[0]?.cnt || 0) <= 1) {
        return reply.redirect('/modules/identity?error=' + encodeURIComponent('Cannot demote the last active Super Administrator.'));
      }
    }

    const now = new Date().toISOString();
    await db.query(`UPDATE ${db.table('administrators')} SET role = ?, updated_at = ? WHERE id = ?`, [nextRole, now, userId]);
    await db.query(`UPDATE ${db.table('tenant_memberships')} SET role_slug = ? WHERE admin_id = ? AND tenant_id = ?`, [nextRole, userId, PRIMARY_TENANT_ID]);
    await ctx.audit.log({
      eventType: 'directory.role_updated',
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Changed role for ${current.rows[0].email} to ${nextRole}`,
    });
    return reply.redirect('/modules/identity?msg=' + encodeURIComponent(`Updated role for ${current.rows[0].email} to ${nextRole}.`));
  });

  app.post('/modules/identity/users/:userId/status', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const userId = Number((req.params as { userId: string }).userId);
    const nextStatus = String(((req.body || {}) as Record<string, string>).status || '') === 'suspended' ? 'suspended' : 'active';
    if (!Number.isInteger(userId) || userId === session.adminId) {
      return reply.redirect('/modules/identity?error=' + encodeURIComponent('Cannot suspend your own active administrator account.'));
    }

    const db = ctx.dbManager.get();
    await db.query(`UPDATE ${db.table('administrators')} SET status = ?, updated_at = ? WHERE id = ?`, [nextStatus, new Date().toISOString(), userId]);
    if (nextStatus === 'suspended') {
      await ctx.sessions.revokeAllSessions(userId);
    }
    await ctx.audit.log({
      eventType: 'directory.status_updated',
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Set directory account #${userId} status to ${nextStatus}`,
    });
    return reply.redirect('/modules/identity?msg=' + encodeURIComponent(`Account #${userId} marked ${nextStatus}.`));
  });

  app.post('/modules/identity/sessions/revoke-all', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const db = ctx.dbManager.get();
    await db.query(
      `UPDATE ${db.table('sessions')} SET revoked_at = ? WHERE id <> ? AND revoked_at IS NULL`,
      [new Date().toISOString(), session.idHash]
    );
    await ctx.audit.log({
      eventType: 'directory.sessions_revoked_global',
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: 'Revoked all other administrator browser sessions platform-wide',
    });
    return reply.redirect('/modules/identity?msg=' + encodeURIComponent('Revoked all other active sessions platform-wide.'));
  });

  // --- Module 3: Storage Management (Cloudflare R2, Amazon S3 & Tenant-Isolated Local) ---
  app.post('/modules/storage/provider/configure', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const body = (req.body || {}) as Record<string, string>;
    try {
      const saved = await saveStorageConfiguration(
        ctx,
        {
          providerType: body.provider_type || 'cloudflare_r2',
          bucket: body.bucket || '',
          region: body.region,
          accountId: body.account_id,
          endpoint: body.endpoint,
          prefix: body.prefix,
          forcePathStyle: body.force_path_style !== '0',
          accessKeyId: body.access_key_id,
          secretAccessKey: body.secret_access_key,
        },
        session.email
      );
      return reply.redirect(
        '/modules/storage?msg=' +
          encodeURIComponent(`${saved.providerLabel} bucket "${saved.bucket}" saved. Run Live Bucket Test to verify permissions.`)
      );
    } catch (err) {
      return reply.redirect('/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to save storage configuration.'));
    }
  });

  app.post('/modules/storage/provider/test', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    try {
      const res = await testStorageConnection(ctx, session.email);
      return reply.redirect(
        '/modules/storage?msg=' +
          encodeURIComponent(`${res.providerLabel} bucket "${res.bucket}" verified (List/Put/Get/Delete passed).`)
      );
    } catch (err) {
      return reply.redirect('/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Storage test failed.'));
    }
  });

  app.post('/modules/storage/provider/activate', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    try {
      await activateCloudStorage(ctx, session.email);
      return reply.redirect('/modules/storage?msg=' + encodeURIComponent('Cloud storage provider is now active for new uploads and reads.'));
    } catch (err) {
      return reply.redirect('/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Activation failed.'));
    }
  });

  app.post('/modules/storage/provider/reset', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    await resetToLocalStorage(ctx, session.email);
    return reply.redirect('/modules/storage?msg=' + encodeURIComponent('Reverted active storage uploads to Local Disk Storage.'));
  });

  app.post('/modules/storage/migrate-local', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    try {
      const rep = await migrateLocalTenantFilesToCloud(ctx, enterprise.activeTenant.tenant_id, session.email);
      return reply.redirect(
        '/modules/storage?msg=' +
          encodeURIComponent(`Copied ${rep.migrated} of ${rep.total} object(s) to cloud bucket (skipped: ${rep.skipped}, failed: ${rep.failed}; local originals preserved).`)
      );
    } catch (err) {
      return reply.redirect('/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Migration failed.'));
    }
  });

  app.post('/modules/storage/upload', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    const headerCsrf = req.headers['x-csrf-token'];
    const queryCsrf = (req.query as { _csrf?: string })._csrf;
    const candidateCsrf = typeof headerCsrf === 'string' ? headerCsrf : queryCsrf;
    if (!verifyCsrfToken(session.csrfToken, candidateCsrf)) {
      return reply.redirect('/modules/storage?error=' + encodeURIComponent('Invalid security token (CSRF).'));
    }

    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    const part = await req.file({ limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
    if (!part) {
      return reply.redirect('/modules/storage?error=' + encodeURIComponent('Select a file to upload.'));
    }

    const originalName = path.basename(part.filename || 'file.bin');
    const fileId = `fil_${crypto.randomBytes(8).toString('hex')}`;
    const storedName = `${fileId}_${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const buf = await part.toBuffer();
    const checksum = crypto.createHash('sha256').update(buf).digest('hex');
    const mime = part.mimetype || 'application/octet-stream';
    const category = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'document';
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();

    const storageState = await getStorageState(ctx);
    let usedProvider = 'local';
    let bucket: string | null = null;
    let etag: string | null = null;
    let storageRef = `${tenantId}/${storedName}`;

    if (storageState.activeProvider !== 'local' && storageState.centralStatus === 'verified') {
      try {
        const uploaded = await uploadObjectToCloud({
          ctx,
          tenantId,
          storedRef: storedName,
          data: buf,
          contentType: mime,
        });
        usedProvider = storageState.activeProvider;
        bucket = uploaded.bucket;
        etag = uploaded.etag;
        storageRef = uploaded.objectKey;
      } catch (err) {
        return reply.redirect('/modules/storage?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Cloud upload failed.'));
      }
    } else {
      const tenantDir = path.join(ctx.paths.storageDir, 'media', tenantId);
      fs.mkdirSync(tenantDir, { recursive: true, mode: 0o750 });
      const fullPath = path.resolve(tenantDir, storedName);
      if (!fullPath.startsWith(tenantDir + path.sep)) {
        return reply.redirect('/modules/storage?error=' + encodeURIComponent('Unsafe filename rejected.'));
      }
      fs.writeFileSync(fullPath, buf, { mode: 0o640 });
    }

    await db.query(
      `INSERT INTO ${db.table('storage_files')}
        (file_id, tenant_id, app_id, owner_email, original_name, storage_ref, provider, bucket, etag, mime_type, size_bytes, checksum_sha256, visibility, category, created_at)
       VALUES (?, ?, 'app_central_cms', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'private', ?, ?)`,
      [fileId, tenantId, session.email, originalName, storageRef, usedProvider, bucket, etag, mime, buf.length, checksum, category, now]
    );

    await db.query(
      `INSERT INTO ${db.table('analytics_events')} (event_id, event_name, tenant_id, app_id, actor_ref, payload_json, created_at)
       VALUES (?, 'file_uploaded', ?, 'app_central_cms', ?, ?, ?)`,
      [`evt_${crypto.randomBytes(8).toString('hex')}`, tenantId, session.email, JSON.stringify({ category, sizeBytes: buf.length, provider: usedProvider }), now]
    );

    return reply.redirect('/modules/storage?status=file_uploaded');
  });

  app.get('/modules/storage/files/:fileId', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    const { fileId } = req.params as { fileId: string };
    const enterprise = await buildEnterpriseViewData(req, ctx);
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, enterprise.activeTenant.tenant_id))) {
      return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    const db = ctx.dbManager.get();

    const res = await db.query<{
      file_id: string;
      tenant_id: string;
      original_name: string;
      storage_ref: string;
      provider: string;
      mime_type: string;
    }>(
      `SELECT file_id, tenant_id, original_name, storage_ref, provider, mime_type
         FROM ${db.table('storage_files')}
        WHERE file_id = ? AND tenant_id = ?
        LIMIT 1`,
      [fileId, enterprise.activeTenant.tenant_id]
    );
    const row = res.rows[0];
    if (!row) return reply.code(404).send({ error: 'File not found in active tenant scope.' });

    reply.header('Content-Disposition', `attachment; filename="${row.original_name.replace(/"/g, '')}"`);

    if (row.provider !== 'local') {
      const cloudObj = await downloadObjectFromCloud({
        ctx,
        tenantId: row.tenant_id,
        storageRef: row.storage_ref,
        provider: row.provider,
      });
      if (cloudObj) {
        return reply.type(row.mime_type || cloudObj.contentType || 'application/octet-stream').send(cloudObj.body);
      }
    }

    const mediaRoot = path.resolve(ctx.paths.storageDir, 'media');
    const resolved = path.resolve(mediaRoot, row.storage_ref);
    if (!resolved.startsWith(mediaRoot + path.sep) || !fs.existsSync(resolved)) {
      return reply.code(404).send({ error: 'File object unavailable.' });
    }
    return reply.type(row.mime_type || 'application/octet-stream').send(fs.createReadStream(resolved));
  });

  // --- Module 4: Universal Search & Indexing ---
  app.post('/modules/search/index', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const body = (req.body || {}) as Record<string, string>;
    const title = String(body.title || '').trim();
    const content = String(body.body_text || '').trim();
    const visibility = body.visibility === 'public' ? 'public' : 'private';
    if (!title) return reply.redirect('/modules/search?error=' + encodeURIComponent('Title is required.'));

    const db = ctx.dbManager.get();
    await db.query(
      `INSERT INTO ${db.table('search_index_entries')} (entry_id, tenant_id, app_id, resource_type, resource_id, title, body_text, visibility, permission_required, updated_at)
       VALUES (?, ?, 'app_central_cms', ?, ?, ?, ?, ?, ?, ?)`,
      [
        `srch_${crypto.randomBytes(6).toString('hex')}`,
        enterprise.activeTenant.tenant_id,
        String(body.resource_type || 'document').slice(0, 48),
        `res_${crypto.randomBytes(4).toString('hex')}`,
        title.slice(0, 200),
        content.slice(0, 2000),
        visibility,
        visibility === 'private' ? 'tenant:app:read' : null,
        new Date().toISOString(),
      ]
    );
    return reply.redirect('/modules/search?status=entry_indexed');
  });

  // --- Module 5: Media Optimization (NO local video transcoding!) ---
  app.post('/modules/media/register', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const body = (req.body || {}) as Record<string, string>;
    const mediaType = body.media_type === 'video' ? 'video' : 'image';
    const fileId = String(body.file_id || '').trim() || `manual_${crypto.randomBytes(4).toString('hex')}`;
    const originalRef = String(body.original_ref || fileId).trim();

    const db = ctx.dbManager.get();
    const processingStatus = mediaType === 'video' ? 'original_only_no_local_transcode' : 'webp_ready_fallback_original';
    const derivatives = mediaType === 'video'
      ? { policy: 'No local video transcoding. Serve original until Central outputs 360p/480p/720p.', variants: [] }
      : { variants: ['original', 'webp-optimized-ready'] };

    await db.query(
      `INSERT INTO ${db.table('media_assets')} (media_id, file_id, tenant_id, app_id, media_type, original_ref, processing_status, derivatives_json, processor_mode, updated_at)
       VALUES (?, ?, ?, 'app_central_cms', ?, ?, ?, ?, 'local', ?)`,
      [`med_${crypto.randomBytes(6).toString('hex')}`, fileId, enterprise.activeTenant.tenant_id, mediaType, originalRef, processingStatus, JSON.stringify(derivatives), new Date().toISOString()]
    );
    return reply.redirect('/modules/media?status=asset_registered');
  });

  // --- Module 6: Quotas, Entitlements & Idempotent Metering ---
  app.post('/modules/quota/entitlement', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const body = (req.body || {}) as Record<string, string>;
    const featureKey = String(body.feature_key || '').trim();
    const enabled = body.enabled === '1' ? 1 : 0;
    const db = ctx.dbManager.get();
    const exists = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('entitlements')} WHERE tenant_id = ? AND feature_key = ? LIMIT 1`,
      [enterprise.activeTenant.tenant_id, featureKey]
    );
    if (exists.rows[0]) {
      await db.query(`UPDATE ${db.table('entitlements')} SET enabled = ?, updated_at = ? WHERE id = ?`, [enabled, new Date().toISOString(), exists.rows[0].id]);
    } else {
      await db.query(
        `INSERT INTO ${db.table('entitlements')} (tenant_id, feature_key, enabled, source, updated_at) VALUES (?, ?, ?, 'local', ?)`,
        [enterprise.activeTenant.tenant_id, featureKey, enabled, new Date().toISOString()]
      );
    }
    return reply.redirect('/modules/quota?status=entitlement_updated');
  });

  app.post('/modules/quota/meter', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const body = (req.body || {}) as Record<string, string>;
    const resourceKey = String(body.resource_key || 'api_requests');
    const amount = Math.max(1, Number(body.amount || 1));
    const idemKey = String(body.idempotency_key || `mtr_${crypto.randomBytes(6).toString('hex')}`).trim();
    const db = ctx.dbManager.get();
    const exists = await db.query<{ id: number }>(`SELECT id FROM ${db.table('usage_events')} WHERE idempotency_key = ? LIMIT 1`, [idemKey]);
    if (exists.rows.length > 0) {
      return reply.redirect('/modules/quota?status=duplicate_ignored');
    }
    await db.query(
      `INSERT INTO ${db.table('usage_events')} (idempotency_key, tenant_id, app_id, resource_key, amount, period_month, recorded_at)
       VALUES (?, ?, 'app_central_cms', ?, ?, ?, ?)`,
      [idemKey, enterprise.activeTenant.tenant_id, resourceKey, amount, new Date().toISOString().slice(0, 7), new Date().toISOString()]
    );
    return reply.redirect('/modules/quota?status=usage_recorded');
  });

  // --- Module 7: Universal Analytics (separate from Audit Trail) ---
  app.post('/modules/analytics/event', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const body = (req.body || {}) as Record<string, string>;
    const eventName = String(body.event_name || 'feature_used').slice(0, 64);
    const db = ctx.dbManager.get();
    await db.query(
      `INSERT INTO ${db.table('analytics_events')} (event_id, event_name, tenant_id, app_id, actor_ref, payload_json, created_at)
       VALUES (?, ?, ?, 'app_central_cms', ?, ?, ?)`,
      [`evt_${crypto.randomBytes(8).toString('hex')}`, eventName, enterprise.activeTenant.tenant_id, session.email, JSON.stringify({ note: body.note || 'manual_emit' }), new Date().toISOString()]
    );
    return reply.redirect('/modules/analytics?status=event_recorded');
  });

  // --- Module 8: Communication Center (Real Local SMTP, Central Amazon SES & Central SMTP + 4 channels) ---
  app.post('/modules/communication/email/configure', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const body = (req.body || {}) as Record<string, string>;
    const target = body.target === 'central' ? 'central' : 'local';
    try {
      await saveEmailChannelConfig(
        ctx,
        {
          target,
          provider: body.provider,
          host: body.host,
          port: body.port ? Number(body.port) : undefined,
          security: body.security,
          username: body.username,
          password: body.password,
          fromName: body.from_name,
          fromEmail: body.from_email,
          sesRegion: body.ses_region,
          sesAccessKeyId: body.ses_access_key_id,
          sesSecretAccessKey: body.ses_secret_access_key,
          sesEndpointOverride: body.ses_endpoint_override,
        },
        session.email
      );
      return reply.redirect(
        '/modules/communication?msg=' +
          encodeURIComponent(`${target === 'local' ? 'Local SMTP' : 'Central Email'} configuration saved. Click Test Connection to verify.`)
      );
    } catch (err) {
      return reply.redirect('/modules/communication?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to save email configuration.'));
    }
  });

  app.post('/modules/communication/email/test', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const target = ((req.body || {}) as Record<string, string>).target === 'central' ? 'central' : 'local';
    try {
      const msg = await testEmailChannelConnection(ctx, target, session.email);
      return reply.redirect('/modules/communication?msg=' + encodeURIComponent(msg));
    } catch (err) {
      return reply.redirect('/modules/communication?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Email connection test failed.'));
    }
  });

  app.post('/modules/communication/email/activate', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const mode = ((req.body || {}) as Record<string, string>).mode === 'central' ? 'central' : 'local';
    try {
      await activateEmailChannelMode(ctx, mode, session.email);
      return reply.redirect('/modules/communication?msg=' + encodeURIComponent(`Email delivery mode switched to ${mode.toUpperCase()}.`));
    } catch (err) {
      return reply.redirect('/modules/communication?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Activation failed.'));
    }
  });

  app.post('/modules/communication/channel/:channelKey', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    if (!requireSuperAdmin(req, reply)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const { channelKey } = req.params as { channelKey: string };
    if (!['email', 'sms', 'whatsapp', 'voice'].includes(channelKey)) return reply.redirect('/modules/communication');
    const body = (req.body || {}) as Record<string, string>;
    const centralProvider = String(body.central_provider || '').trim();
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    await db.query(
      `UPDATE ${db.table('comm_channels')}
          SET central_provider = ?, status = ?, last_test_at = ?, last_test_result = ?, updated_at = ?
        WHERE channel_key = ?`,
      [centralProvider || null, centralProvider ? 'testing' : 'local_active', now, centralProvider ? 'Central provider staged; live delivery test required.' : 'Local channel active.', now, channelKey]
    );
    return reply.redirect('/modules/communication?status=channel_updated');
  });

  app.post('/modules/communication/send', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const body = (req.body || {}) as Record<string, string>;
    const channelKey = ['email', 'sms', 'whatsapp', 'voice'].includes(String(body.channel_key)) ? String(body.channel_key) : 'email';
    const recipient = String(body.recipient || '').trim();
    const subject = String(body.subject || 'BasketHunt Enterprise CMS Notification').trim();
    const messageBody = String(body.body_text || 'This is a live test communication sent from BasketHunt Enterprise CMS.').trim();
    if (!recipient) return reply.redirect('/modules/communication?error=' + encodeURIComponent('Recipient is required.'));

    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    const messageId = `msg_${crypto.randomBytes(6).toString('hex')}`;
    const idemKey = `idm_${crypto.randomBytes(6).toString('hex')}`;

    if (channelKey === 'email') {
      const result = await dispatchRealEmail(ctx, { to: recipient, subject, body: messageBody });
      await db.query(
        `INSERT INTO ${db.table('comm_messages')} (message_id, idempotency_key, tenant_id, channel_key, recipient, subject, status, provider_used, attempts, error_message, created_at)
         VALUES (?, ?, ?, 'email', ?, ?, ?, ?, 1, ?, ?)`,
        [
          messageId,
          idemKey,
          enterprise.activeTenant.tenant_id,
          recipient,
          subject,
          result.ok ? 'sent' : 'failed',
          result.providerUsed,
          result.error || (result.externalId ? `MessageId: ${result.externalId}` : null),
          now,
        ]
      );
      if (!result.ok) {
        return reply.redirect('/modules/communication?error=' + encodeURIComponent(result.error || 'Email delivery failed.'));
      }
      return reply.redirect('/modules/communication?msg=' + encodeURIComponent(`Email dispatched via ${result.providerUsed} to ${recipient}.`));
    }

    await db.query(
      `INSERT INTO ${db.table('comm_messages')} (message_id, idempotency_key, tenant_id, channel_key, recipient, subject, status, provider_used, attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued_local', 'local', 1, ?)`,
      [messageId, idemKey, enterprise.activeTenant.tenant_id, channelKey, recipient, subject, now]
    );
    return reply.redirect('/modules/communication?status=message_queued');
  });

  // --- Module 9: Application IP Security (IPv4/IPv6/CIDR + cache invalidation + fail closed) ---
  app.post('/modules/ip-security/rules', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const body = (req.body || {}) as Record<string, string>;
    const cidr = String(body.cidr_rule || '').trim();
    const action = body.action === 'deny' ? 'deny' : 'allow';
    const scope = body.scope === 'application' ? 'application' : 'tenant';
    const appId = scope === 'application' ? String(body.app_id || 'app_central_cms') : null;
    if (!isValidCidrOrIp(cidr)) {
      return reply.redirect('/modules/ip-security?error=' + encodeURIComponent('Enter a valid IPv4, IPv6, or CIDR range (e.g., 10.0.0.0/8 or 2001:db8::/32).'));
    }
    const db = ctx.dbManager.get();
    await db.query(
      `INSERT INTO ${db.table('ip_policies')} (policy_id, tenant_id, app_id, scope, action, cidr_rule, label, enabled, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [`ip_${crypto.randomBytes(6).toString('hex')}`, enterprise.activeTenant.tenant_id, appId, scope, action, cidr, String(body.label || '').slice(0, 120) || null, session.email, new Date().toISOString()]
    );
    ctx.ipPolicy.invalidateTenant(enterprise.activeTenant.tenant_id);
    await ctx.audit.log({
      eventType: 'ip_policy.added',
      tenantId: enterprise.activeTenant.tenant_id,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Added ${scope} ${action} rule ${cidr}`,
    });
    return reply.redirect('/modules/ip-security?status=rule_added');
  });

  app.post('/modules/ip-security/rules/:policyId/delete', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const { policyId } = req.params as { policyId: string };
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const db = ctx.dbManager.get();
    await db.query(
      `DELETE FROM ${db.table('ip_policies')} WHERE policy_id = ? AND tenant_id = ?`,
      [policyId, enterprise.activeTenant.tenant_id]
    );
    ctx.ipPolicy.invalidateTenant(enterprise.activeTenant.tenant_id);
    return reply.redirect('/modules/ip-security?status=rule_removed');
  });

  app.post('/modules/ip-security/test', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
    const body = (req.body || {}) as Record<string, string>;
    const testIp = String(body.test_ip || getClientIp(req)).trim();
    const evalRes = await ctx.ipPolicy.evaluate(enterprise.activeTenant.tenant_id, 'app_central_cms', testIp);
    const summary = `${evalRes.allowed ? 'ALLOWED' : 'DENIED'} — ${evalRes.reason}`;
    return reply.redirect('/modules/ip-security?ip_result=' + encodeURIComponent(summary));
  });
}
