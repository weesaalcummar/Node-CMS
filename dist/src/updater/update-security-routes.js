import { PRODUCT_NAME } from '../core/constants.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp, isSameOriginRequest, verifyCsrfToken } from '../middleware/security.js';
import { verifyPassword } from '../auth/password.js';
import { consumeRecoveryCode, verifyTotpCode } from '../auth/totp.js';
import { buildEnterpriseViewData, requireSuperAdmin } from '../enterprise/enterprise-context.js';
import { formatFingerprint, parseAndValidateEd25519PublicKey } from './crypto.js';
import { ConflictError, ValidationError } from '../core/errors.js';
import { BoundedTtlMap } from '../core/bounded-cache.js';
const KEY_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const KEY_RATE_LIMIT_MAX_OPS = 25;
const keyRateBuckets = new BoundedTtlMap(1000, KEY_RATE_LIMIT_WINDOW_MS);
function checkKeyMutationRateLimit(actorKey) {
    const now = Date.now();
    const cutoff = now - KEY_RATE_LIMIT_WINDOW_MS;
    const recent = (keyRateBuckets.get(actorKey) || []).filter((ts) => ts >= cutoff);
    if (recent.length >= KEY_RATE_LIMIT_MAX_OPS) {
        const oldest = recent[0] || now;
        keyRateBuckets.set(actorKey, recent);
        return {
            allowed: false,
            retryAfterSec: Math.max(1, Math.ceil((oldest + KEY_RATE_LIMIT_WINDOW_MS - now) / 1000)),
        };
    }
    recent.push(now);
    keyRateBuckets.set(actorKey, recent);
    return { allowed: true, retryAfterSec: 0 };
}
function respondsWithJson(req) {
    return String(req.headers.accept || '').includes('application/json');
}
function sendErrorResponse(req, reply, statusCode, message) {
    if (respondsWithJson(req)) {
        return reply.code(statusCode).send({ ok: false, error: message });
    }
    return reply.redirect('/super-admin/settings/update-security?error=' + encodeURIComponent(message));
}
async function verifySuperAdminReauthAndMfa(req, ctx, password, mfaCode) {
    const session = req.cmsSession;
    const db = ctx.dbManager.get();
    const adminRes = await db.query(`SELECT password_hash, COALESCE(mfa_enabled, 0) AS mfa_enabled, mfa_secret_id, mfa_recovery_hashes_json
       FROM ${db.table('administrators')}
      WHERE id = ? LIMIT 1`, [session.adminId]);
    const admin = adminRes.rows[0];
    if (!admin) {
        return { ok: false, statusCode: 403, error: 'Administrator account not found.' };
    }
    const pwdOk = await verifyPassword(String(password || ''), admin.password_hash);
    if (!pwdOk) {
        await ctx.audit.log({
            eventType: 'update_key.reauth_failed',
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: 'Failed password reauthentication for Update Security key management',
        });
        return {
            ok: false,
            statusCode: 403,
            error: 'Password verification failed. Enter your current Super Admin password.',
        };
    }
    if (Number(admin.mfa_enabled) === 1) {
        const cleanCode = String(mfaCode || '').trim();
        if (!cleanCode) {
            return {
                ok: false,
                statusCode: 403,
                error: 'MFA verification code is required because Two-Factor Authentication is enabled on your account.',
            };
        }
        const totpSecret = admin.mfa_secret_id ? await ctx.vault.getPlaintextForService(admin.mfa_secret_id) : null;
        let mfaOk = Boolean(totpSecret && verifyTotpCode(totpSecret, cleanCode));
        if (!mfaOk && admin.mfa_recovery_hashes_json) {
            const rec = consumeRecoveryCode(admin.mfa_recovery_hashes_json, cleanCode);
            if (rec.matched) {
                mfaOk = true;
                await db.query(`UPDATE ${db.table('administrators')} SET mfa_recovery_hashes_json = ?, updated_at = ? WHERE id = ?`, [rec.remainingHashesJson, new Date().toISOString(), session.adminId]);
            }
        }
        if (!mfaOk) {
            await ctx.audit.log({
                eventType: 'update_key.mfa_failed',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: 'Failed MFA verification for Update Security key management',
            });
            return { ok: false, statusCode: 403, error: 'Invalid MFA authenticator or recovery code.' };
        }
    }
    await ctx.sessions.markReauthVerified(session.idHash);
    return { ok: true };
}
export function registerUpdateSecurityRoutes(app, ctx) {
    // Update Security dashboard page (Super Admin -> Platform Settings -> Update Security)
    app.get('/settings/update-security', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const db = ctx.dbManager.get();
        const [enterprise, adminMfaRes, auditRes] = await Promise.all([
            buildEnterpriseViewData(req, ctx, 'super_admin'),
            db.query(`SELECT COALESCE(mfa_enabled, 0) AS mfa_enabled FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`, [session.adminId]),
            db.query(`SELECT id, event_type, actor_email, ip_address, summary, created_at
           FROM ${db.table('audit_logs')}
          WHERE event_type LIKE 'update_key.%' OR event_type LIKE 'update.package_%'
          ORDER BY id DESC LIMIT 30`),
        ]);
        const summary = ctx.updateTrustStore.getStatusSummary();
        const managedKeys = ctx.updateTrustStore.listManagedKeys().map((k) => ({
            ...k,
            fingerprintFormatted: formatFingerprint(k.fingerprintSha256),
        }));
        const externalKeys = ctx.updateTrustStore.listExternalKeys().map((k) => ({
            ...k,
            fingerprintFormatted: formatFingerprint(k.fingerprintSha256),
        }));
        const query = req.query;
        const statusNotices = {
            key_added: 'Trusted Ed25519 public key validated, saved, and activated.',
            key_rotated: 'Trusted Ed25519 public key rotation completed.',
            key_revoked: 'Trusted public key revoked.',
            key_recovered: 'Last trusted key revoked via explicitly confirmed recovery workflow.',
        };
        return reply.view('updates/security.njk', {
            title: `Update Security · ${PRODUCT_NAME}`,
            activeNav: 'update-security',
            session,
            ...enterprise,
            csrfToken: session.csrfToken,
            mfaEnabled: Number(adminMfaRes.rows[0]?.mfa_enabled || 0) === 1,
            summary,
            managedKeys,
            externalKeys,
            keyAudits: auditRes.rows,
            notice: query.status ? statusNotices[query.status] || 'Update security settings updated.' : null,
            error: query.error || null,
        });
    });
    // Validate a pasted or uploaded Ed25519 public key without storing it
    app.post('/settings/update-security/validate', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        if (!isSameOriginRequest(req)) {
            return reply.code(403).send({ ok: false, error: 'Cross-origin request rejected.' });
        }
        const headerCsrf = req.headers['x-csrf-token'];
        const body = (req.body || {});
        const candidateCsrf = typeof headerCsrf === 'string' ? headerCsrf : String(body._csrf || '');
        if (!verifyCsrfToken(session.csrfToken, candidateCsrf)) {
            return reply.code(403).send({ ok: false, error: 'Invalid or missing security token (CSRF).' });
        }
        const rate = checkKeyMutationRateLimit(`validate:${session.adminId}:${getClientIp(req)}`);
        if (!rate.allowed) {
            return reply.code(429).send({
                ok: false,
                error: `Too many key validation attempts. Please wait ${rate.retryAfterSec}s.`,
            });
        }
        const rawKey = String(body.public_key || '');
        try {
            const parsed = parseAndValidateEd25519PublicKey(rawKey);
            const managedDup = ctx.updateTrustStore
                .listManagedKeys()
                .find((k) => k.fingerprintSha256 === parsed.fingerprintSha256 && k.status === 'active');
            const externalDup = ctx.updateTrustStore
                .listExternalKeys()
                .find((k) => k.fingerprintSha256 === parsed.fingerprintSha256 && k.status === 'active');
            if (managedDup || externalDup) {
                return reply.code(409).send({
                    ok: false,
                    error: `Duplicate key detected (Key ID ${parsed.keyId}). This Ed25519 public key is already active.`,
                });
            }
            return reply.send({
                ok: true,
                keyId: parsed.keyId,
                algorithm: parsed.algorithm,
                fingerprintSha256: parsed.fingerprintSha256,
                fingerprintFormatted: formatFingerprint(parsed.fingerprintSha256),
                canonicalPem: parsed.canonicalPem,
            });
        }
        catch (err) {
            return reply.code(400).send({
                ok: false,
                error: err instanceof Error ? err.message : 'Invalid Ed25519 public key.',
            });
        }
    });
    // Save & Activate a new trusted Ed25519 public key
    app.post('/settings/update-security/keys', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const rate = checkKeyMutationRateLimit(`mutate:${session.adminId}:${getClientIp(req)}`);
        if (!rate.allowed) {
            return sendErrorResponse(req, reply, 429, `Rate limit exceeded. Retry in ${rate.retryAfterSec}s.`);
        }
        const body = (req.body || {});
        const confirmed = body.confirm_trust === 'yes' || body.confirm_trust === 'on' || body.confirm_trust === 'true';
        if (!confirmed) {
            return sendErrorResponse(req, reply, 400, 'Please confirm the SHA-256 fingerprint before activating this trusted key.');
        }
        const authCheck = await verifySuperAdminReauthAndMfa(req, ctx, body.confirm_password || '', body.mfa_code || '');
        if (!authCheck.ok) {
            return sendErrorResponse(req, reply, authCheck.statusCode, authCheck.error);
        }
        try {
            const record = await ctx.updateTrustStore.addKey({
                name: body.key_name || '',
                description: body.description || '',
                rawKey: body.public_key || '',
                configuredBy: session.email,
                source: 'dashboard',
            });
            await ctx.audit.log({
                eventType: 'update_key.added',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Activated trusted Ed25519 update key "${record.name}" (${record.keyId})`,
                metadata: {
                    keyId: record.keyId,
                    fingerprintSha256: record.fingerprintSha256,
                    source: record.source,
                },
            });
            if (respondsWithJson(req)) {
                return reply.send({ ok: true, key: record });
            }
            return reply.redirect('/super-admin/settings/update-security?status=key_added');
        }
        catch (err) {
            const status = err instanceof ConflictError ? 409 : err instanceof ValidationError ? 400 : 400;
            const msg = err instanceof Error ? err.message : 'Unable to save trusted public key.';
            await ctx.audit.log({
                eventType: 'update_key.rejected',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Rejected trusted update key addition: ${msg}`.slice(0, 240),
            });
            return sendErrorResponse(req, reply, status, msg);
        }
    });
    // Rotate an existing dashboard-managed key (add replacement + optionally revoke old)
    app.post('/settings/update-security/keys/:keyId/rotate', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const rate = checkKeyMutationRateLimit(`mutate:${session.adminId}:${getClientIp(req)}`);
        if (!rate.allowed) {
            return sendErrorResponse(req, reply, 429, `Rate limit exceeded. Retry in ${rate.retryAfterSec}s.`);
        }
        const { keyId } = req.params;
        const body = (req.body || {});
        const confirmed = body.confirm_rotate === 'yes' || body.confirm_rotate === 'on' || body.confirm_rotate === 'true';
        if (!confirmed) {
            return sendErrorResponse(req, reply, 400, 'Please confirm key rotation before proceeding.');
        }
        const authCheck = await verifySuperAdminReauthAndMfa(req, ctx, body.confirm_password || '', body.mfa_code || '');
        if (!authCheck.ok) {
            return sendErrorResponse(req, reply, authCheck.statusCode, authCheck.error);
        }
        try {
            const revokeOld = body.revoke_old === 'yes' || body.revoke_old === 'on' || body.revoke_old === 'true';
            const result = await ctx.updateTrustStore.rotateKey({
                oldKeyId: keyId,
                newName: body.new_key_name || '',
                newDescription: body.new_description || '',
                newRawKey: body.new_public_key || '',
                revokeOld,
                configuredBy: session.email,
            });
            await ctx.audit.log({
                eventType: 'update_key.rotated',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Rotated trusted key ${keyId} -> ${result.newKey.keyId} (oldRevoked=${result.oldKeyRevoked})`,
                metadata: {
                    oldKeyId: keyId,
                    newKeyId: result.newKey.keyId,
                    oldKeyRevoked: result.oldKeyRevoked,
                },
            });
            if (respondsWithJson(req)) {
                return reply.send({ ok: true, ...result });
            }
            return reply.redirect('/super-admin/settings/update-security?status=key_rotated');
        }
        catch (err) {
            const status = err instanceof ConflictError ? 409 : 400;
            return sendErrorResponse(req, reply, status, err instanceof Error ? err.message : 'Key rotation failed.');
        }
    });
    // Revoke a dashboard-managed key (blocks removing last active key)
    app.post('/settings/update-security/keys/:keyId/revoke', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const rate = checkKeyMutationRateLimit(`mutate:${session.adminId}:${getClientIp(req)}`);
        if (!rate.allowed) {
            return sendErrorResponse(req, reply, 429, `Rate limit exceeded. Retry in ${rate.retryAfterSec}s.`);
        }
        const { keyId } = req.params;
        const body = (req.body || {});
        const authCheck = await verifySuperAdminReauthAndMfa(req, ctx, body.confirm_password || '', body.mfa_code || '');
        if (!authCheck.ok) {
            return sendErrorResponse(req, reply, authCheck.statusCode, authCheck.error);
        }
        try {
            const revoked = await ctx.updateTrustStore.revokeKey({
                keyId,
                actorEmail: session.email,
                reason: body.reason || 'Revoked from Update Security settings',
                allowLastKeyRemoval: false,
            });
            await ctx.audit.log({
                eventType: 'update_key.revoked',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Revoked trusted update key "${revoked.name}" (${revoked.keyId})`,
                metadata: { keyId: revoked.keyId, reason: revoked.revokedReason },
            });
            if (respondsWithJson(req)) {
                return reply.send({ ok: true, key: revoked });
            }
            return reply.redirect('/super-admin/settings/update-security?status=key_revoked');
        }
        catch (err) {
            const status = err instanceof ConflictError ? 409 : 400;
            return sendErrorResponse(req, reply, status, err instanceof Error ? err.message : 'Unable to revoke key.');
        }
    });
    // Explicitly confirmed recovery workflow to revoke the last active trusted key
    app.post('/settings/update-security/keys/:keyId/recover-revoke', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const rate = checkKeyMutationRateLimit(`mutate:${session.adminId}:${getClientIp(req)}`);
        if (!rate.allowed) {
            return sendErrorResponse(req, reply, 429, `Rate limit exceeded. Retry in ${rate.retryAfterSec}s.`);
        }
        const { keyId } = req.params;
        const body = (req.body || {});
        if (String(body.confirm_phrase || '').trim() !== 'REVOKE LAST KEY') {
            return sendErrorResponse(req, reply, 400, 'Recovery confirmation phrase mismatch. Type "REVOKE LAST KEY" exactly to proceed.');
        }
        const authCheck = await verifySuperAdminReauthAndMfa(req, ctx, body.confirm_password || '', body.mfa_code || '');
        if (!authCheck.ok) {
            return sendErrorResponse(req, reply, authCheck.statusCode, authCheck.error);
        }
        try {
            const revoked = await ctx.updateTrustStore.revokeKey({
                keyId,
                actorEmail: session.email,
                reason: body.reason || 'Emergency recovery revocation of last active key',
                allowLastKeyRemoval: true,
            });
            await ctx.audit.log({
                eventType: 'update_key.recovery_revoked',
                actorEmail: session.email,
                ipAddress: getClientIp(req),
                summary: `Emergency recovery revoked last active update key "${revoked.name}" (${revoked.keyId})`,
                metadata: { keyId: revoked.keyId, reason: revoked.revokedReason },
            });
            if (respondsWithJson(req)) {
                return reply.send({ ok: true, key: revoked });
            }
            return reply.redirect('/super-admin/settings/update-security?status=key_recovered');
        }
        catch (err) {
            return sendErrorResponse(req, reply, 400, err instanceof Error ? err.message : 'Recovery revocation failed.');
        }
    });
}
