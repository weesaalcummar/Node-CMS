import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../core/app-context.js';
import { CMS_VERSION, PRODUCT_NAME } from '../core/constants.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from './password.js';
import {
  clearSessionCookie,
  ensurePreAuthCsrfCookie,
  extractCsrfFromRequest,
  getClientIp,
  isSameOriginRequest,
  setSessionCookie,
  verifyPreAuthCsrf,
} from '../middleware/security.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { buildEnterpriseViewData } from '../enterprise/enterprise-context.js';

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Enter a valid email address.'),
  password: z.string().min(1, 'Password is required.').max(256),
});

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/login', async (req, reply) => {
    if (!ctx.configStore.isInstalled()) {
      return reply.redirect('/install');
    }
    if (req.cmsSession) {
      return reply.redirect('/');
    }
    const csrfToken = ensurePreAuthCsrfCookie(req, reply, ctx.configStore.getSessionSecret());
    const query = req.query as { message?: string; error?: string };
    return reply.view('auth/login.njk', {
      title: `Sign In · ${PRODUCT_NAME}`,
      productName: PRODUCT_NAME,
      siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
      cmsVersion: ctx.configStore.getCurrentVersion() || CMS_VERSION,
      csrfToken,
      notice: query.message === 'logged_out' ? 'You have been signed out safely.' : null,
      error: query.error || null,
    });
  });

  app.post('/login', async (req, reply) => {
    if (!ctx.configStore.isInstalled()) {
      return reply.redirect('/install');
    }
    const secret = ctx.configStore.getSessionSecret();
    const expectedCsrf = ensurePreAuthCsrfCookie(req, reply, secret);
    const providedCsrf = extractCsrfFromRequest(req);
    const ip = getClientIp(req);

    if (!verifyPreAuthCsrf(req, req.cookies?.['bh_cms_csrf'], providedCsrf, secret)) {
      ctx.logger.warn('auth', 'Login CSRF/origin check rejected request', {
        sameOrigin: isSameOriginRequest(req),
        hasCookie: Boolean(req.cookies?.['bh_cms_csrf']),
        hasFormToken: Boolean(providedCsrf),
        origin: String(req.headers.origin || ''),
        host: String(req.headers['x-forwarded-host'] || req.headers.host || ''),
      });
      return reply.code(403).view('auth/login.njk', {
        title: `Sign In · ${PRODUCT_NAME}`,
        productName: PRODUCT_NAME,
        siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
        cmsVersion: ctx.configStore.getCurrentVersion(),
        csrfToken: expectedCsrf,
        error: 'Your security token expired. Please submit the form again.',
      });
    }

    const parsed = loginSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return reply.code(400).view('auth/login.njk', {
        title: `Sign In · ${PRODUCT_NAME}`,
        productName: PRODUCT_NAME,
        siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
        cmsVersion: ctx.configStore.getCurrentVersion(),
        csrfToken: expectedCsrf,
        error: parsed.error.issues[0]?.message || 'Please enter valid credentials.',
      });
    }

    const { email, password } = parsed.data;
    const rate = await ctx.rateLimiter.check(email, ip);
    if (!rate.allowed) {
      await ctx.audit.log({
        eventType: 'auth.rate_limited',
        actorEmail: email,
        ipAddress: ip,
        summary: `Login temporarily blocked due to repeated failed attempts`,
      });
      return reply.code(429).view('auth/login.njk', {
        title: `Sign In · ${PRODUCT_NAME}`,
        productName: PRODUCT_NAME,
        siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
        cmsVersion: ctx.configStore.getCurrentVersion(),
        csrfToken: expectedCsrf,
        error: `Too many failed sign-in attempts. Please wait ${Math.ceil(rate.retryAfterSec / 60)} minute(s) before trying again.`,
      });
    }

    const db = ctx.dbManager.get();
    const adminRes = await db.query<{
      id: number;
      full_name: string;
      email: string;
      password_hash: string;
      role: string;
      status: string;
    }>(
      `SELECT id, full_name, email, password_hash, role, status
         FROM ${db.table('administrators')}
        WHERE email = ?
        LIMIT 1`,
      [email]
    );

    const admin = adminRes.rows[0];
    const passwordValid = admin ? await verifyPassword(password, admin.password_hash) : false;

    if (!admin || admin.status !== 'active' || !passwordValid) {
      await ctx.rateLimiter.record(email, ip, false);
      await ctx.audit.log({
        eventType: 'auth.login_failed',
        actorEmail: email,
        ipAddress: ip,
        summary: 'Failed administrator sign-in attempt',
      });
      return reply.code(401).view('auth/login.njk', {
        title: `Sign In · ${PRODUCT_NAME}`,
        productName: PRODUCT_NAME,
        siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
        cmsVersion: ctx.configStore.getCurrentVersion(),
        csrfToken: expectedCsrf,
        email,
        error: 'Invalid email address or password.',
      });
    }

    // Revoke any old session cookie if present (session regeneration/rotation)
    if (req.cmsSession) {
      await ctx.sessions.revokeByHash(req.cmsSession.idHash);
    }

    const newSession = await ctx.sessions.create({
      adminId: Number(admin.id),
      ipAddress: ip,
      userAgent: String(req.headers['user-agent'] || 'unknown'),
    });

    await ctx.rateLimiter.record(email, ip, true);
    await db.query(
      `UPDATE ${db.table('administrators')} SET last_login_at = ? WHERE id = ?`,
      [new Date().toISOString(), admin.id]
    );
    await ctx.audit.log({
      eventType: 'auth.login_success',
      actorEmail: admin.email,
      ipAddress: ip,
      summary: 'Super Admin signed in',
    });

    setSessionCookie(req, reply, newSession.rawToken);
    return reply.redirect('/');
  });

  app.post('/logout', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    requireValidCsrf(req, req.cmsSession?.csrfToken);

    if (req.cmsSession) {
      await ctx.sessions.revokeByHash(req.cmsSession.idHash);
      await ctx.audit.log({
        eventType: 'auth.logout',
        actorEmail: req.cmsSession.email,
        ipAddress: getClientIp(req),
        summary: 'Super Admin signed out',
      });
    }
    clearSessionCookie(req, reply);
    return reply.redirect('/login?message=logged_out');
  });

  app.get('/profile', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    const db = ctx.dbManager.get();
    const sessions = await ctx.sessions.listForAdmin(session.adminId, session.idHash);
    const audits = await db.query<{
      event_type: string;
      ip_address: string;
      summary: string;
      created_at: string;
    }>(
      `SELECT event_type, ip_address, summary, created_at
         FROM ${db.table('audit_logs')}
        WHERE actor_email = ?
        ORDER BY id DESC
        LIMIT 20`,
      [session.email]
    );

    const query = req.query as { status?: string; error?: string };
    const enterprise = await buildEnterpriseViewData(req, ctx);
    return reply.view('dashboard/profile.njk', {
      title: `My Profile · ${PRODUCT_NAME}`,
      activeNav: 'profile',
      session,
      ...enterprise,
      csrfToken: session.csrfToken,
      siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
      cmsVersion: ctx.configStore.getCurrentVersion(),
      activeSessions: sessions,
      authHistory: audits.rows,
      timezone: ctx.configStore.get()?.timezone || 'UTC',
      notice:
        query.status === 'password_changed'
          ? 'Password updated successfully. Other active sessions were signed out.'
          : query.status === 'sessions_revoked'
            ? 'All other active sessions have been revoked.'
            : query.status === 'profile_saved'
              ? 'Profile details saved.'
              : null,
      error: query.error || null,
    });
  });

  app.post('/profile/update', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const body = (req.body || {}) as Record<string, string>;
    const fullName = String(body.full_name || '').trim();
    if (fullName.length < 2 || fullName.length > 120) {
      return reply.redirect('/profile?error=' + encodeURIComponent('Full name must be between 2 and 120 characters.'));
    }

    const db = ctx.dbManager.get();
    await db.query(
      `UPDATE ${db.table('administrators')} SET full_name = ?, updated_at = ? WHERE id = ?`,
      [fullName, new Date().toISOString(), session.adminId]
    );
    await ctx.audit.log({
      eventType: 'profile.updated',
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: 'Updated Super Admin profile name',
    });
    return reply.redirect('/profile?status=profile_saved');
  });

  app.post('/profile/password', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    const body = (req.body || {}) as Record<string, string>;
    const currentPassword = String(body.current_password || '');
    const newPassword = String(body.new_password || '');
    const confirmPassword = String(body.confirm_password || '');

    if (newPassword !== confirmPassword) {
      return reply.redirect('/profile?error=' + encodeURIComponent('New passwords do not match.'));
    }
    const strength = validatePasswordStrength(newPassword);
    if (!strength.valid) {
      return reply.redirect('/profile?error=' + encodeURIComponent(strength.message || 'Weak password.'));
    }

    const db = ctx.dbManager.get();
    const res = await db.query<{ password_hash: string }>(
      `SELECT password_hash FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`,
      [session.adminId]
    );
    const valid = res.rows[0] ? await verifyPassword(currentPassword, res.rows[0].password_hash) : false;
    if (!valid) {
      return reply.redirect('/profile?error=' + encodeURIComponent('Current password is incorrect.'));
    }

    const nextHash = await hashPassword(newPassword);
    await db.query(
      `UPDATE ${db.table('administrators')} SET password_hash = ?, updated_at = ? WHERE id = ?`,
      [nextHash, new Date().toISOString(), session.adminId]
    );
    await ctx.sessions.revokeOtherSessions(session.adminId, session.idHash);
    await ctx.sessions.markReauthVerified(session.idHash);
    await ctx.audit.log({
      eventType: 'auth.password_changed',
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: 'Super Admin password changed and other sessions revoked',
    });
    return reply.redirect('/profile?status=password_changed');
  });

  app.post('/profile/sessions/revoke-others', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);

    await ctx.sessions.revokeOtherSessions(session.adminId, session.idHash);
    await ctx.audit.log({
      eventType: 'auth.sessions_revoked',
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: 'Revoked all other active administrator sessions',
    });
    return reply.redirect('/profile?status=sessions_revoked');
  });
}
