import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CMS_VERSION, PRODUCT_NAME } from '../core/constants.js';
import { hashPassword, validatePasswordStrength, verifyDummyPassword, verifyPassword } from './password.js';
import { clearSessionCookie, ensurePreAuthCsrfCookie, extractCsrfFromRequest, getClientIp, isSameOriginRequest, resolveCookieOptions, setSessionCookie, verifyCsrfToken, verifyPreAuthCsrf, } from '../middleware/security.js';
import { enforcePostAuthIpPolicy, requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { isValidVariantKey, readOrGenerateVariant } from '../enterprise/image-optimizer.js';
import { buildEnterpriseViewData, getPublicPrimaryBranding, resolveActiveTenant, setPanelCookie, setTenantCookie, } from '../enterprise/enterprise-context.js';
import { DEFAULT_APP_ID, PRIMARY_TENANT_ID } from '../enterprise/bootstrap.js';
import { createAuthorizationRequest, getOidcBannerState, getOidcState, handleOidcCallback, } from '../enterprise/oidc-service.js';
import { buildSamlMetadataXml, createSamlAuthnRequestUrl, getSamlState, handleSamlAcsPost, resolveSamlUrls, } from '../enterprise/saml-service.js';
import { buildOtpAuthUri, consumeRecoveryCode, generateBase32Secret, generateQrCodeDataUrl, generateRecoveryCodes, hashRecoveryCode, verifyTotpCode, } from './totp.js';
const OIDC_TX_COOKIE = 'bh_cms_oidc_tx';
const SAML_TX_COOKIE = 'bh_cms_saml_tx';
const MFA_TX_COOKIE = 'bh_cms_mfa_tx';
const MFA_SETUP_COOKIE = 'bh_cms_mfa_setup';
const MFA_RECOVERY_FLASH_COOKIE = 'bh_cms_mfa_rec';
const loginSchema = z.object({
    email: z.string().trim().toLowerCase().email('Enter a valid email address.'),
    password: z.string().min(1, 'Password is required.').max(256),
});
async function safeLoginBranding(ctx) {
    try {
        return await getPublicPrimaryBranding(ctx);
    }
    catch {
        return undefined;
    }
}
async function safeOidcBanner(ctx) {
    try {
        return await getOidcBannerState(ctx);
    }
    catch {
        return { enabled: false, providerLabel: 'Central OIDC', preset: 'baskethunt' };
    }
}
async function safeSamlBanner(ctx) {
    try {
        const s = await getSamlState(ctx);
        return {
            enabled: s.config.enabled && !s.config.detached,
            providerLabel: s.config.providerLabel,
        };
    }
    catch {
        return { enabled: false, providerLabel: 'SAML 2.0 SSO' };
    }
}
function setEncryptedCookie(req, reply, name, ctx, payload, maxAgeSeconds) {
    const enc = ctx.vault.encrypt(JSON.stringify(payload));
    const raw = Buffer.from(JSON.stringify(enc), 'utf8').toString('base64url');
    reply.setCookie(name, raw, resolveCookieOptions(req, maxAgeSeconds, true));
}
function readEncryptedCookie(req, ctx, name) {
    const raw = req.cookies?.[name];
    if (!raw)
        return null;
    try {
        const enc = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
        return JSON.parse(ctx.vault.decrypt(enc));
    }
    catch {
        return null;
    }
}
function clearTempCookie(req, reply, name) {
    reply.clearCookie(name, { ...resolveCookieOptions(req, 0, true), maxAge: 0 });
}
function detectImageExt(buf) {
    if (buf.length < 12)
        return null;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { ext: '.png', mime: 'image/png' };
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return { ext: '.jpg', mime: 'image/jpeg' };
    }
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
        return { ext: '.webp', mime: 'image/webp' };
    }
    return null;
}
export function registerAuthRoutes(app, ctx) {
    app.get('/login', async (req, reply) => {
        if (!ctx.configStore.isInstalled()) {
            return reply.redirect('/install');
        }
        if (req.cmsSession) {
            return reply.redirect(req.cmsSession.role === 'super_admin' ? '/super-admin' : '/admin/users');
        }
        const csrfToken = ensurePreAuthCsrfCookie(req, reply, ctx.configStore.getSessionSecret());
        const query = req.query;
        const [activeBranding, oidcConfig, samlConfig] = await Promise.all([
            safeLoginBranding(ctx),
            safeOidcBanner(ctx),
            safeSamlBanner(ctx),
        ]);
        const notice = query.message === 'logged_out'
            ? 'Signed out successfully.'
            : query.message === 'logged_out_everywhere'
                ? 'All active sessions across all applications have been revoked.'
                : null;
        return reply.view('auth/login.njk', {
            title: `Sign In · ${PRODUCT_NAME}`,
            productName: PRODUCT_NAME,
            siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
            cmsVersion: ctx.configStore.getCurrentVersion() || CMS_VERSION,
            activeBranding,
            oidcConfig,
            samlConfig,
            csrfToken,
            notice,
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
            const [activeBranding, oidcConfig] = await Promise.all([safeLoginBranding(ctx), safeOidcBanner(ctx)]);
            return reply.code(403).view('auth/login.njk', {
                title: `Sign In · ${PRODUCT_NAME}`,
                productName: PRODUCT_NAME,
                siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
                cmsVersion: ctx.configStore.getCurrentVersion(),
                activeBranding,
                oidcConfig,
                csrfToken: expectedCsrf,
                error: 'Your security token expired. Please submit the form again.',
            });
        }
        const parsed = loginSchema.safeParse(req.body || {});
        if (!parsed.success) {
            const [activeBranding, oidcConfig] = await Promise.all([safeLoginBranding(ctx), safeOidcBanner(ctx)]);
            return reply.code(400).view('auth/login.njk', {
                title: `Sign In · ${PRODUCT_NAME}`,
                productName: PRODUCT_NAME,
                siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
                cmsVersion: ctx.configStore.getCurrentVersion(),
                activeBranding,
                oidcConfig,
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
            const [activeBranding, oidcConfig] = await Promise.all([safeLoginBranding(ctx), safeOidcBanner(ctx)]);
            return reply.code(429).view('auth/login.njk', {
                title: `Sign In · ${PRODUCT_NAME}`,
                productName: PRODUCT_NAME,
                siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
                cmsVersion: ctx.configStore.getCurrentVersion(),
                activeBranding,
                oidcConfig,
                csrfToken: expectedCsrf,
                error: `Too many failed sign-in attempts. Please wait ${Math.ceil(rate.retryAfterSec / 60)} minute(s) before trying again.`,
            });
        }
        const db = ctx.dbManager.get();
        const adminRes = await db.query(`SELECT id, full_name, email, password_hash, role, status, COALESCE(mfa_enabled, 0) AS mfa_enabled
         FROM ${db.table('administrators')}
        WHERE email = ?
        LIMIT 1`, [email]);
        const admin = adminRes.rows[0];
        // Run identical-cost dummy scrypt verification when email does not exist to prevent
        // timing-based account enumeration while keeping work factor (N=16384, r=8, p=1) unchanged.
        const passwordValid = admin
            ? await verifyPassword(password, admin.password_hash)
            : await verifyDummyPassword(password);
        if (!admin || admin.status !== 'active' || !passwordValid) {
            const [activeBranding, oidcConfig] = await Promise.all([
                safeLoginBranding(ctx),
                safeOidcBanner(ctx),
                ctx.rateLimiter.record(email, ip, false),
                ctx.audit.log({
                    eventType: 'auth.login_failed',
                    actorEmail: email,
                    ipAddress: ip,
                    summary: 'Failed administrator sign-in attempt',
                }),
            ]);
            return reply.code(401).view('auth/login.njk', {
                title: `Sign In · ${PRODUCT_NAME}`,
                productName: PRODUCT_NAME,
                siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
                cmsVersion: ctx.configStore.getCurrentVersion(),
                activeBranding,
                oidcConfig,
                csrfToken: expectedCsrf,
                email,
                error: 'Invalid email address or password.',
            });
        }
        if (req.cmsSession) {
            await ctx.sessions.revokeByHash(req.cmsSession.idHash);
            req.cmsSession = null;
        }
        await ctx.rateLimiter.record(email, ip, true);
        const ipGate = await enforcePostAuthIpPolicy(req, reply, ctx, {
            id: Number(admin.id),
            email: admin.email,
            role: admin.role,
        });
        if (!ipGate.allowed)
            return;
        // Enforce TOTP MFA verification before granting full session when MFA is enabled
        if (Number(admin.mfa_enabled) === 1) {
            setEncryptedCookie(req, reply, MFA_TX_COOKIE, ctx, {
                adminId: Number(admin.id),
                email: admin.email,
                method: 'password',
                oidcIdToken: null,
                createdAt: Date.now(),
            }, 300);
            return reply.redirect('/login/mfa');
        }
        const [newSession] = await Promise.all([
            ctx.sessions.create({
                adminId: Number(admin.id),
                ipAddress: ip,
                userAgent: String(req.headers['user-agent'] || 'unknown'),
                activeTenantId: ipGate.preferredTenantId,
            }),
            db.query(`UPDATE ${db.table('administrators')} SET last_login_at = ? WHERE id = ?`, [new Date().toISOString(), admin.id]),
            ctx.audit.log({
                eventType: 'auth.login_success',
                tenantId: ipGate.preferredTenantId || null,
                actorEmail: admin.email,
                ipAddress: ip,
                summary: `${admin.role === 'super_admin' ? 'Super Admin' : 'User'} signed in via Local Directory`,
            }),
        ]);
        if (ipGate.preferredTenantId) {
            setTenantCookie(req, reply, ipGate.preferredTenantId);
        }
        setPanelCookie(req, reply, admin.role === 'super_admin' ? 'super_admin' : 'tenant_admin');
        setSessionCookie(req, reply, newSession.rawToken);
        return reply.redirect(admin.role === 'super_admin' ? '/super-admin' : '/admin/users');
    });
    // TOTP Step-Up Verification Challenge
    app.get('/login/mfa', async (req, reply) => {
        if (!ctx.configStore.isInstalled())
            return reply.redirect('/install');
        if (req.cmsSession)
            return reply.redirect(req.cmsSession.role === 'super_admin' ? '/super-admin' : '/admin/users');
        const tx = readEncryptedCookie(req, ctx, MFA_TX_COOKIE);
        if (!tx || Date.now() - tx.createdAt > 5 * 60 * 1000) {
            clearTempCookie(req, reply, MFA_TX_COOKIE);
            return reply.redirect('/login?error=' + encodeURIComponent('MFA challenge expired. Sign in again.'));
        }
        const csrfToken = ensurePreAuthCsrfCookie(req, reply, ctx.configStore.getSessionSecret());
        const activeBranding = await safeLoginBranding(ctx);
        const query = req.query;
        return reply.view('auth/mfa.njk', {
            title: `Two-Factor Verification · ${PRODUCT_NAME}`,
            productName: PRODUCT_NAME,
            siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
            cmsVersion: ctx.configStore.getCurrentVersion() || CMS_VERSION,
            activeBranding,
            csrfToken,
            email: tx.email,
            error: query.error || null,
        });
    });
    app.post('/login/mfa', async (req, reply) => {
        if (!ctx.configStore.isInstalled())
            return reply.redirect('/install');
        const secret = ctx.configStore.getSessionSecret();
        const expectedCsrf = ensurePreAuthCsrfCookie(req, reply, secret);
        const providedCsrf = extractCsrfFromRequest(req);
        if (!verifyPreAuthCsrf(req, req.cookies?.['bh_cms_csrf'], providedCsrf, secret)) {
            return reply.redirect('/login/mfa?error=' + encodeURIComponent('Security token expired. Try again.'));
        }
        const tx = readEncryptedCookie(req, ctx, MFA_TX_COOKIE);
        if (!tx || Date.now() - tx.createdAt > 5 * 60 * 1000) {
            clearTempCookie(req, reply, MFA_TX_COOKIE);
            return reply.redirect('/login?error=' + encodeURIComponent('MFA session expired. Please sign in again.'));
        }
        const body = (req.body || {});
        const code = String(body.code || '').trim();
        const db = ctx.dbManager.get();
        const adminRes = await db.query(`SELECT id, email, role, status, mfa_secret_id, mfa_recovery_hashes_json
         FROM ${db.table('administrators')}
        WHERE id = ? LIMIT 1`, [tx.adminId]);
        const admin = adminRes.rows[0];
        if (!admin || admin.status !== 'active' || !admin.mfa_secret_id) {
            clearTempCookie(req, reply, MFA_TX_COOKIE);
            return reply.redirect('/login?error=' + encodeURIComponent('MFA configuration unavailable.'));
        }
        const totpSecret = await ctx.vault.getPlaintextForService(admin.mfa_secret_id);
        let verified = Boolean(totpSecret && verifyTotpCode(totpSecret, code));
        let usedRecovery = false;
        if (!verified) {
            const rec = consumeRecoveryCode(admin.mfa_recovery_hashes_json, code);
            if (rec.matched) {
                verified = true;
                usedRecovery = true;
                await db.query(`UPDATE ${db.table('administrators')} SET mfa_recovery_hashes_json = ?, updated_at = ? WHERE id = ?`, [rec.remainingHashesJson, new Date().toISOString(), admin.id]);
            }
        }
        if (!verified) {
            const activeBranding = await safeLoginBranding(ctx);
            return reply.code(401).view('auth/mfa.njk', {
                title: `Two-Factor Verification · ${PRODUCT_NAME}`,
                productName: PRODUCT_NAME,
                siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
                cmsVersion: ctx.configStore.getCurrentVersion() || CMS_VERSION,
                activeBranding,
                csrfToken: expectedCsrf,
                email: admin.email,
                error: 'Invalid 6-digit authenticator code or recovery code.',
            });
        }
        clearTempCookie(req, reply, MFA_TX_COOKIE);
        req.cmsSession = null;
        const ip = getClientIp(req);
        const ipGate = await enforcePostAuthIpPolicy(req, reply, ctx, {
            id: Number(admin.id),
            email: admin.email,
            role: admin.role,
        });
        if (!ipGate.allowed)
            return;
        const [newSession] = await Promise.all([
            ctx.sessions.create({
                adminId: Number(admin.id),
                ipAddress: ip,
                userAgent: String(req.headers['user-agent'] || 'unknown'),
                oidcIdToken: tx.oidcIdToken,
                activeTenantId: ipGate.preferredTenantId,
            }),
            db.query(`UPDATE ${db.table('administrators')} SET last_login_at = ? WHERE id = ?`, [new Date().toISOString(), admin.id]),
            ctx.audit.log({
                eventType: 'auth.mfa_verified',
                tenantId: ipGate.preferredTenantId || null,
                actorEmail: admin.email,
                ipAddress: ip,
                summary: usedRecovery ? 'Completed sign-in using single-use MFA recovery code' : 'Completed sign-in with TOTP MFA verification',
            }),
        ]);
        if (ipGate.preferredTenantId) {
            setTenantCookie(req, reply, ipGate.preferredTenantId);
        }
        setPanelCookie(req, reply, admin.role === 'super_admin' ? 'super_admin' : 'tenant_admin');
        setSessionCookie(req, reply, newSession.rawToken);
        return reply.redirect(admin.role === 'super_admin' ? '/super-admin' : '/admin/users');
    });
    // OIDC Authorization Flow
    app.get('/auth/oidc/login', async (req, reply) => {
        if (!ctx.configStore.isInstalled())
            return reply.redirect('/install');
        try {
            const { authorizeUrl, encryptedTxCookie } = await createAuthorizationRequest(req, ctx);
            reply.setCookie(OIDC_TX_COOKIE, encryptedTxCookie, resolveCookieOptions(req, 600, true));
            return reply.redirect(authorizeUrl);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Unable to start OIDC sign-in.';
            return reply.redirect('/login?error=' + encodeURIComponent(msg));
        }
    });
    app.get('/auth/oidc/callback', async (req, reply) => {
        if (!ctx.configStore.isInstalled())
            return reply.redirect('/install');
        const query = (req.query || {});
        const encryptedTxCookie = req.cookies?.[OIDC_TX_COOKIE];
        clearTempCookie(req, reply, OIDC_TX_COOKIE);
        try {
            const result = await handleOidcCallback(ctx, encryptedTxCookie, {
                code: query.code,
                state: query.state,
                error: query.error,
                errorDescription: query.error_description,
            });
            const ip = getClientIp(req);
            if (req.cmsSession) {
                await ctx.sessions.revokeByHash(req.cmsSession.idHash);
                req.cmsSession = null;
            }
            const ipGate = await enforcePostAuthIpPolicy(req, reply, ctx, {
                id: result.admin.id,
                email: result.admin.email,
                role: result.admin.role,
            });
            if (!ipGate.allowed)
                return;
            if (Number(result.admin.mfa_enabled) === 1) {
                setEncryptedCookie(req, reply, MFA_TX_COOKIE, ctx, {
                    adminId: result.admin.id,
                    email: result.admin.email,
                    method: 'oidc',
                    oidcIdToken: result.idToken,
                    createdAt: Date.now(),
                }, 300);
                return reply.redirect('/login/mfa');
            }
            const newSession = await ctx.sessions.create({
                adminId: result.admin.id,
                ipAddress: ip,
                userAgent: String(req.headers['user-agent'] || 'unknown'),
                oidcIdToken: result.idToken,
                activeTenantId: ipGate.preferredTenantId,
            });
            await ctx.audit.log({
                eventType: 'auth.oidc_login_success',
                tenantId: ipGate.preferredTenantId || null,
                actorEmail: result.admin.email,
                ipAddress: ip,
                summary: `Signed in via OIDC (${result.providerLabel}) as ${result.admin.role}`,
            });
            if (ipGate.preferredTenantId) {
                setTenantCookie(req, reply, ipGate.preferredTenantId);
            }
            setPanelCookie(req, reply, result.admin.role === 'super_admin' ? 'super_admin' : 'tenant_admin');
            setSessionCookie(req, reply, newSession.rawToken);
            return reply.redirect(result.admin.role === 'super_admin' ? '/super-admin' : '/admin/users');
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'OIDC authentication failed.';
            await ctx.audit.log({
                eventType: 'auth.oidc_login_failed',
                actorEmail: 'oidc-callback',
                ipAddress: getClientIp(req),
                summary: `OIDC callback failed: ${msg}`,
            });
            return reply.redirect('/login?error=' + encodeURIComponent(msg));
        }
    });
    // SAML 2.0 Service Provider Metadata, AuthnRequest & ACS
    app.get('/auth/saml/metadata', async (req, reply) => {
        if (!ctx.configStore.isInstalled())
            return reply.code(404).send();
        const { config } = await getSamlState(ctx);
        const urls = resolveSamlUrls(req, ctx);
        const xml = buildSamlMetadataXml({
            entityId: config.spEntityId || urls.entityId,
            acsUrl: urls.acsUrl,
        });
        return reply.type('application/samlmetadata+xml; charset=utf-8').send(xml);
    });
    app.get('/auth/saml/login', async (req, reply) => {
        if (!ctx.configStore.isInstalled())
            return reply.redirect('/install');
        try {
            const { redirectUrl, encryptedTxCookie } = await createSamlAuthnRequestUrl(req, ctx);
            reply.setCookie(SAML_TX_COOKIE, encryptedTxCookie, resolveCookieOptions(req, 600, true));
            return reply.redirect(redirectUrl);
        }
        catch (err) {
            return reply.redirect('/login?error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to start SAML sign-in.'));
        }
    });
    app.post('/auth/saml/acs', async (req, reply) => {
        if (!ctx.configStore.isInstalled())
            return reply.redirect('/install');
        const body = (req.body || {});
        const encryptedTxCookie = req.cookies?.[SAML_TX_COOKIE];
        clearTempCookie(req, reply, SAML_TX_COOKIE);
        try {
            const urls = resolveSamlUrls(req, ctx);
            const oidc = await getOidcState(ctx).catch(() => null);
            const result = await handleSamlAcsPost(ctx, {
                samlResponseB64: String(body.SAMLResponse || ''),
                relayState: body.RelayState,
                encryptedTxCookie,
                expectedSpEntityId: urls.entityId,
                roleMapping: oidc?.config.roleMapping,
            });
            const ip = getClientIp(req);
            if (req.cmsSession) {
                await ctx.sessions.revokeByHash(req.cmsSession.idHash);
                req.cmsSession = null;
            }
            const ipGate = await enforcePostAuthIpPolicy(req, reply, ctx, {
                id: result.admin.id,
                email: result.admin.email,
                role: result.admin.role,
            });
            if (!ipGate.allowed)
                return;
            if (Number(result.admin.mfa_enabled) === 1) {
                setEncryptedCookie(req, reply, MFA_TX_COOKIE, ctx, {
                    adminId: result.admin.id,
                    email: result.admin.email,
                    method: 'saml2',
                    oidcIdToken: null,
                    createdAt: Date.now(),
                }, 300);
                return reply.redirect('/login/mfa');
            }
            const newSession = await ctx.sessions.create({
                adminId: result.admin.id,
                ipAddress: ip,
                userAgent: String(req.headers['user-agent'] || 'unknown'),
                activeTenantId: ipGate.preferredTenantId,
            });
            await ctx.audit.log({
                eventType: 'auth.saml_login_success',
                tenantId: ipGate.preferredTenantId || null,
                actorEmail: result.admin.email,
                ipAddress: ip,
                summary: `Signed in via SAML 2.0 (${result.providerLabel}) as ${result.admin.role}`,
            });
            if (ipGate.preferredTenantId) {
                setTenantCookie(req, reply, ipGate.preferredTenantId);
            }
            setPanelCookie(req, reply, result.admin.role === 'super_admin' ? 'super_admin' : 'tenant_admin');
            setSessionCookie(req, reply, newSession.rawToken);
            return reply.redirect(result.admin.role === 'super_admin' ? '/super-admin' : '/admin/users');
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'SAML 2.0 verification failed.';
            await ctx.audit.log({
                eventType: 'auth.saml_login_failed',
                actorEmail: 'saml-acs',
                ipAddress: getClientIp(req),
                summary: `SAML ACS failed: ${msg}`,
            });
            return reply.redirect('/login?error=' + encodeURIComponent(msg));
        }
    });
    app.post('/logout', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        requireValidCsrf(req, req.cmsSession?.csrfToken);
        if (req.cmsSession) {
            await Promise.all([
                ctx.sessions.revokeByHash(req.cmsSession.idHash),
                ctx.audit.log({
                    eventType: 'auth.logout',
                    actorEmail: req.cmsSession.email,
                    ipAddress: getClientIp(req),
                    summary: 'Administrator signed out of current session',
                }),
            ]);
        }
        clearSessionCookie(req, reply);
        return reply.redirect('/login?message=logged_out');
    });
}
export function registerProfileRoutes(app, ctx) {
    const profileBase = (req) => (req.url.startsWith('/super-admin') ? '/super-admin/profile' : '/profile');
    // My Account, Profile & Photo, Security & Privacy Prefs, Password Management, MFA & Recovery
    app.get('/profile', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        if (session.role === 'super_admin' && !req.url.startsWith('/super-admin')) {
            return reply.redirect('/super-admin/profile');
        }
        const db = ctx.dbManager.get();
        const [sessions, audits, adminRes, enterprise] = await Promise.all([
            ctx.sessions.listForAdmin(session.adminId, session.idHash),
            db.query(`SELECT event_type, ip_address, summary, created_at
           FROM ${db.table('audit_logs')}
          WHERE actor_email = ?
          ORDER BY id DESC
          LIMIT 20`, [session.email]),
            db.query(`SELECT full_name, email, role, job_title, phone, avatar_ref, COALESCE(mfa_enabled, 0) AS mfa_enabled,
                oidc_provider, oidc_subject, security_prefs_json, created_at, last_login_at
           FROM ${db.table('administrators')}
          WHERE id = ?
          LIMIT 1`, [session.adminId]),
            buildEnterpriseViewData(req, ctx),
        ]);
        const adminRow = adminRes.rows[0];
        let securityPrefs = { loginAlerts: true, requireReauthSensitive: true, sessionTimeoutHours: 8 };
        if (adminRow?.security_prefs_json) {
            try {
                securityPrefs = { ...securityPrefs, ...JSON.parse(adminRow.security_prefs_json) };
            }
            catch {
                // default
            }
        }
        // Clear any abandoned pending TOTP setup on page load so refreshing always returns
        // cleanly to "Not Configured" rather than leaving the card stuck awaiting verification.
        const existingPendingMfa = readEncryptedCookie(req, ctx, MFA_SETUP_COOKIE);
        if (existingPendingMfa) {
            clearTempCookie(req, reply, MFA_SETUP_COOKIE);
        }
        const newRecoveryCodes = readEncryptedCookie(req, ctx, MFA_RECOVERY_FLASH_COOKIE);
        if (newRecoveryCodes) {
            clearTempCookie(req, reply, MFA_RECOVERY_FLASH_COOKIE);
        }
        const query = req.query;
        const noticeMap = {
            password_changed: 'Password updated successfully. Other active sessions were signed out.',
            sessions_revoked: 'All other active sessions have been revoked.',
            profile_saved: 'Account directory details saved.',
            avatar_saved: 'Profile photo updated.',
            avatar_reset: 'Profile photo removed; initials badge restored.',
            security_saved: 'Security & privacy preferences saved.',
            mfa_enabled: 'TOTP Two-Factor Authentication is now enabled. Store your recovery codes safely.',
            mfa_disabled: 'TOTP Two-Factor Authentication has been disabled.',
            mfa_cancelled: 'TOTP setup was cancelled. Your account remains unchanged.',
        };
        return reply.view('dashboard/profile.njk', {
            title: `My Account · ${PRODUCT_NAME}`,
            activeNav: 'profile',
            profileBase: profileBase(req),
            session,
            ...enterprise,
            adminProfile: adminRow,
            securityPrefs,
            newRecoveryCodes,
            csrfToken: session.csrfToken,
            siteName: ctx.configStore.get()?.siteName || PRODUCT_NAME,
            cmsVersion: ctx.configStore.getCurrentVersion(),
            activeSessions: sessions,
            authHistory: audits.rows,
            timezone: ctx.configStore.get()?.timezone || 'UTC',
            notice: (query.status && noticeMap[query.status]) || null,
            error: query.error || null,
        });
    });
    app.post('/profile/update', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const fullName = String(body.full_name || '').trim();
        const jobTitle = String(body.job_title || '').trim().slice(0, 120);
        const phone = String(body.phone || '').trim().slice(0, 48);
        if (fullName.length < 2 || fullName.length > 120) {
            return reply.redirect(`${profileBase(req)}?` + 'error=' + encodeURIComponent('Full name must be between 2 and 120 characters.'));
        }
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('administrators')} SET full_name = ?, job_title = ?, phone = ?, updated_at = ? WHERE id = ?`, [fullName, jobTitle || null, phone || null, new Date().toISOString(), session.adminId]);
        await ctx.audit.log({
            eventType: 'profile.updated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Updated account directory profile details',
        });
        return reply.redirect(`${profileBase(req)}?` + 'status=profile_saved');
    });
    app.post('/profile/avatar', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        const headerCsrf = req.headers['x-csrf-token'];
        const queryCsrf = req.query._csrf;
        const candidateCsrf = typeof headerCsrf === 'string' ? headerCsrf : queryCsrf;
        if (!verifyCsrfToken(session.csrfToken, candidateCsrf)) {
            return reply.redirect(`${profileBase(req)}?` + 'error=' + encodeURIComponent('Invalid security token (CSRF).'));
        }
        const part = await req.file({ limits: { fileSize: 2 * 1024 * 1024, files: 1 } });
        if (!part) {
            return reply.redirect(`${profileBase(req)}?` + 'error=' + encodeURIComponent('Select a PNG, JPEG, or WebP photo (max 2 MB).'));
        }
        const buf = await part.toBuffer();
        const tenantInfo = await resolveActiveTenant(req, ctx);
        const tenantId = tenantInfo.activeTenant.tenant_id || PRIMARY_TENANT_ID;
        let mediaItem;
        try {
            mediaItem = await ctx.media.uploadMedia({
                tenantId,
                appId: DEFAULT_APP_ID,
                ownerEmail: session.email,
                originalName: part.filename || 'avatar.png',
                mimeType: part.mimetype || 'application/octet-stream',
                buffer: buf,
                visibility: 'private',
                sourceContext: 'avatar',
                title: `${session.fullName} Profile Photo`,
            });
        }
        catch (err) {
            return reply.redirect(`${profileBase(req)}?` + 'error=' + encodeURIComponent(err instanceof Error ? err.message : 'Unable to upload profile avatar.'));
        }
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('administrators')} SET avatar_file_id = ?, avatar_ref = ?, updated_at = ? WHERE id = ?`, [mediaItem.file_id, mediaItem.file_id, new Date().toISOString(), session.adminId]);
        await ctx.audit.log({
            eventType: 'profile.avatar_updated',
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Updated profile avatar photo via Media Library (${mediaItem.file_id})`,
        });
        return reply.redirect(`${profileBase(req)}?` + 'status=avatar_saved#photo');
    });
    app.post('/profile/avatar/reset', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('administrators')} SET avatar_file_id = NULL, avatar_ref = NULL, updated_at = ? WHERE id = ?`, [new Date().toISOString(), session.adminId]);
        return reply.redirect(`${profileBase(req)}?` + 'status=avatar_reset#photo');
    });
    app.get('/profile/avatar/:adminId', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const { adminId } = req.params;
        const query = req.query;
        const idNum = Number(adminId);
        if (!Number.isInteger(idNum) || idNum <= 0) {
            return reply.code(404).send();
        }
        const session = req.cmsSession;
        if (session.role !== 'super_admin' && session.adminId !== idNum) {
            return reply.code(403).send({ error: 'Forbidden' });
        }
        const db = ctx.dbManager.get();
        let ref = null;
        let fileId = null;
        try {
            const res = await db.query(`SELECT avatar_ref, avatar_file_id FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [idNum]);
            ref = res.rows[0]?.avatar_ref ?? null;
            fileId = res.rows[0]?.avatar_file_id ?? null;
        }
        catch {
            const res = await db.query(`SELECT avatar_ref FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [idNum]);
            ref = res.rows[0]?.avatar_ref ?? null;
        }
        const mediaId = fileId || (ref && ref.startsWith('fil_') ? ref : null);
        if (mediaId) {
            const item = await ctx.media.getMediaItem(mediaId);
            if (item) {
                if (query.original !== '1' && query.variant && isValidVariantKey(query.variant)) {
                    const requestedVar = query.variant;
                    const variantData = await readOrGenerateVariant(ctx, item.file_id, item.tenant_id, requestedVar, item.mime_type);
                    if (variantData) {
                        const etag = `"${variantData.etag}"`;
                        if (req.headers['if-none-match'] === etag) {
                            return reply.code(304).send();
                        }
                        reply.header('X-Content-Type-Options', 'nosniff');
                        reply.header('ETag', etag);
                        reply.header('Cache-Control', 'private, max-age=86400, must-revalidate');
                        return reply.type(variantData.mimeType).send(variantData.buffer);
                    }
                }
                const content = await ctx.media.readMediaBytes(item);
                if (content) {
                    const etag = item.checksum_sha256 ? `"${item.checksum_sha256.slice(0, 16)}"` : undefined;
                    if (etag && req.headers['if-none-match'] === etag) {
                        return reply.code(304).send();
                    }
                    reply.header('X-Content-Type-Options', 'nosniff');
                    if (etag)
                        reply.header('ETag', etag);
                    reply.header('Cache-Control', 'private, max-age=3600, must-revalidate');
                    return reply.type(content.mimeType).send(content.buffer);
                }
            }
        }
        if (!ref)
            return reply.code(404).send();
        const avatarDir = path.resolve(ctx.paths.storageDir, 'avatars', String(idNum));
        const full = path.resolve(avatarDir, path.basename(ref));
        if (!full.startsWith(avatarDir + path.sep) || !fs.existsSync(full)) {
            return reply.code(404).send();
        }
        const ext = path.extname(full).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Cache-Control', 'private, max-age=300');
        return reply.type(mime).send(fs.createReadStream(full));
    });
    app.post('/profile/security-prefs', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const prefs = {
            loginAlerts: body.login_alerts === 'on' || body.login_alerts === '1',
            requireReauthSensitive: body.require_reauth_sensitive === 'on' || body.require_reauth_sensitive === '1',
            sessionTimeoutHours: Math.min(24, Math.max(1, Number(body.session_timeout_hours || 8))),
        };
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('administrators')} SET security_prefs_json = ?, updated_at = ? WHERE id = ?`, [JSON.stringify(prefs), new Date().toISOString(), session.adminId]);
        await ctx.audit.log({
            eventType: 'profile.security_prefs_updated',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Updated account security and privacy preferences',
            metadata: prefs,
        });
        return reply.redirect(`${profileBase(req)}?` + 'status=security_saved#security');
    });
    app.post('/profile/mfa/begin', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const secretBase32 = generateBase32Secret(20);
        const siteName = ctx.configStore.get()?.siteName || PRODUCT_NAME;
        const otpAuthUri = buildOtpAuthUri({
            issuer: siteName,
            accountEmail: session.email,
            secretBase32,
        });
        const qrDataUrl = await generateQrCodeDataUrl(otpAuthUri);
        setEncryptedCookie(req, reply, MFA_SETUP_COOKIE, ctx, {
            adminId: session.adminId,
            secretBase32,
            otpAuthUri,
            createdAt: Date.now(),
        }, 900);
        const wantsJson = String(req.headers.accept || '').includes('application/json') ||
            req.headers['x-requested-with'] === 'fetch';
        if (wantsJson) {
            return reply.header('Cache-Control', 'no-store').send({
                ok: true,
                secretBase32,
                otpAuthUri,
                qrDataUrl,
            });
        }
        return reply.redirect(`${profileBase(req)}#mfa`);
    });
    app.post('/profile/mfa/cancel', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        clearTempCookie(req, reply, MFA_SETUP_COOKIE);
        const wantsJson = String(req.headers.accept || '').includes('application/json') ||
            req.headers['x-requested-with'] === 'fetch';
        if (wantsJson) {
            return reply.header('Cache-Control', 'no-store').send({ ok: true });
        }
        return reply.redirect(`${profileBase(req)}?status=mfa_cancelled#mfa`);
    });
    app.post('/profile/mfa/confirm', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const wantsJson = String(req.headers.accept || '').includes('application/json') ||
            req.headers['x-requested-with'] === 'fetch';
        const pending = readEncryptedCookie(req, ctx, MFA_SETUP_COOKIE);
        if (!pending || pending.adminId !== session.adminId || Date.now() - pending.createdAt > 15 * 60 * 1000) {
            const msg = 'MFA setup session expired. Click Configure TOTP to start again.';
            if (wantsJson)
                return reply.code(400).send({ ok: false, error: msg, expired: true });
            return reply.redirect(`${profileBase(req)}?error=${encodeURIComponent(msg)}#mfa`);
        }
        const body = (req.body || {});
        const code = String(body.totp_code || '').trim();
        if (!verifyTotpCode(pending.secretBase32, code)) {
            const msg = 'The 6-digit authenticator code did not match. Check your device clock and try again.';
            if (wantsJson)
                return reply.code(400).send({ ok: false, error: msg });
            return reply.redirect(`${profileBase(req)}?error=${encodeURIComponent(msg)}#mfa`);
        }
        const secretId = await ctx.vault.store({
            name: `mfa_totp_admin_${session.adminId}`,
            value: pending.secretBase32,
            scope: 'identity:mfa',
            providerTag: 'totp',
            actorEmail: session.email,
        });
        const recoveryCodes = generateRecoveryCodes(8);
        const recoveryHashes = recoveryCodes.map((c) => hashRecoveryCode(c));
        const db = ctx.dbManager.get();
        await db.query(`UPDATE ${db.table('administrators')}
          SET mfa_enabled = 1, mfa_secret_id = ?, mfa_recovery_hashes_json = ?, updated_at = ?
        WHERE id = ?`, [secretId, JSON.stringify(recoveryHashes), new Date().toISOString(), session.adminId]);
        clearTempCookie(req, reply, MFA_SETUP_COOKIE);
        setEncryptedCookie(req, reply, MFA_RECOVERY_FLASH_COOKIE, ctx, recoveryCodes, 300);
        await ctx.audit.log({
            eventType: 'auth.mfa_enabled',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Enabled TOTP Two-Factor Authentication with 8 recovery codes',
        });
        const redirectUrl = `${profileBase(req)}?status=mfa_enabled#mfa`;
        if (wantsJson) {
            return reply.header('Cache-Control', 'no-store').send({ ok: true, redirectUrl });
        }
        return reply.redirect(redirectUrl);
    });
    app.post('/profile/mfa/disable', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const db = ctx.dbManager.get();
        const row = await db.query(`SELECT mfa_secret_id FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]);
        const secretId = row.rows[0]?.mfa_secret_id;
        if (secretId) {
            await ctx.vault.revoke(secretId);
        }
        await db.query(`UPDATE ${db.table('administrators')}
          SET mfa_enabled = 0, mfa_secret_id = NULL, mfa_recovery_hashes_json = NULL, updated_at = ?
        WHERE id = ?`, [new Date().toISOString(), session.adminId]);
        clearTempCookie(req, reply, MFA_SETUP_COOKIE);
        await ctx.audit.log({
            eventType: 'auth.mfa_disabled',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Disabled TOTP Two-Factor Authentication',
        });
        return reply.redirect(`${profileBase(req)}?` + 'status=mfa_disabled#mfa');
    });
    app.post('/profile/password', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const body = (req.body || {});
        const currentPassword = String(body.current_password || '');
        const newPassword = String(body.new_password || '');
        const confirmPassword = String(body.confirm_password || '');
        if (newPassword !== confirmPassword) {
            return reply.redirect(`${profileBase(req)}?` + 'error=' + encodeURIComponent('New passwords do not match.') + '#password');
        }
        const strength = validatePasswordStrength(newPassword);
        if (!strength.valid) {
            return reply.redirect(`${profileBase(req)}?` + 'error=' + encodeURIComponent(strength.message || 'Weak password.') + '#password');
        }
        const db = ctx.dbManager.get();
        const res = await db.query(`SELECT password_hash FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]);
        const valid = res.rows[0] ? await verifyPassword(currentPassword, res.rows[0].password_hash) : false;
        if (!valid) {
            return reply.redirect(`${profileBase(req)}?` + 'error=' + encodeURIComponent('Current password is incorrect.') + '#password');
        }
        const nextHash = await hashPassword(newPassword);
        await db.query(`UPDATE ${db.table('administrators')} SET password_hash = ?, updated_at = ? WHERE id = ?`, [nextHash, new Date().toISOString(), session.adminId]);
        await ctx.sessions.revokeOtherSessions(session.adminId, session.idHash);
        await ctx.sessions.markReauthVerified(session.idHash);
        await ctx.audit.log({
            eventType: 'auth.password_changed',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Password changed and other active sessions revoked',
        });
        return reply.redirect(`${profileBase(req)}?` + 'status=password_changed#password');
    });
    app.post('/profile/sessions/revoke-others', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        await ctx.sessions.revokeOtherSessions(session.adminId, session.idHash);
        await ctx.audit.log({
            eventType: 'auth.sessions_revoked',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Revoked all other active sessions',
        });
        return reply.redirect(`${profileBase(req)}?` + 'status=sessions_revoked');
    });
    app.post('/profile/sessions/:sessionPrefix/revoke', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const prefix = String(req.params.sessionPrefix || '').trim();
        if (!/^[a-f0-9]{8,12}$/i.test(prefix)) {
            return reply.redirect(`${profileBase(req)}?error=` + encodeURIComponent('Invalid session identifier.'));
        }
        const sessions = await ctx.sessions.listForAdmin(session.adminId, session.idHash);
        const target = sessions.find((s) => s.idHashPrefix === prefix);
        if (!target) {
            return reply.redirect(`${profileBase(req)}?error=` + encodeURIComponent('Session not found or already revoked.'));
        }
        await ctx.sessions.revokeByHash(target.fullHash);
        await ctx.audit.log({
            eventType: 'auth.session_revoked',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Revoked browser session ${target.idHashPrefix} (${target.deviceSummary})`,
        });
        return reply.redirect(`${profileBase(req)}?status=sessions_revoked`);
    });
}
