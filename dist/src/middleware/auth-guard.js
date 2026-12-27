import { PRODUCT_NAME, SESSION_COOKIE_NAME } from '../core/constants.js';
import { AuthError } from '../core/errors.js';
import { DEFAULT_APP_ID, PRIMARY_TENANT_ID } from '../enterprise/bootstrap.js';
import { ACTIVE_TENANT_COOKIE, getAuthorizedTenants, resolveActiveTenant, } from '../enterprise/enterprise-context.js';
import { clearSessionCookie, extractCsrfFromRequest, getClientIp, isSameOriginRequest, verifyCsrfToken, } from './security.js';
export async function attachSessionIfPresent(req, ctx) {
    if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
        req.cmsSession = null;
        return;
    }
    const raw = req.cookies?.[SESSION_COOKIE_NAME];
    if (!raw) {
        req.cmsSession = null;
        return;
    }
    try {
        req.cmsSession = await ctx.sessions.validate(raw);
        if (req.cmsSession) {
            req.csrfToken = req.cmsSession.csrfToken;
        }
    }
    catch {
        req.cmsSession = null;
    }
}
export function requireAuth(req, reply, ctx) {
    if (!ctx.configStore.isInstalled()) {
        void reply.redirect('/install');
        return false;
    }
    if (!req.cmsSession) {
        const isHtmx = Boolean(req.headers['hx-request']);
        const acceptsJson = String(req.headers.accept || '').includes('application/json');
        if (isHtmx) {
            reply.header('HX-Redirect', '/login');
            void reply.code(401).send('Session expired. Redirecting to login.');
            return false;
        }
        if (acceptsJson) {
            void reply.code(401).send({ error: 'Authentication required.' });
            return false;
        }
        void reply.redirect('/login');
        return false;
    }
    return true;
}
export function requireValidCsrf(req, expectedToken) {
    if (!isSameOriginRequest(req)) {
        throw new AuthError('Cross-origin request rejected.', 403);
    }
    const provided = extractCsrfFromRequest(req);
    if (!verifyCsrfToken(expectedToken, provided)) {
        throw new AuthError('Invalid or missing security token (CSRF). Please refresh and try again.', 403);
    }
}
function escapeHtmlText(val) {
    return val.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
export function sendIpBlockedResponse(req, reply, reason, clientIp) {
    const urlPath = (req.url.split('?')[0] || '/').toLowerCase();
    const acceptsJson = String(req.headers.accept || '').includes('application/json');
    const isApi = urlPath.startsWith('/api/');
    const isHtmx = Boolean(req.headers['hx-request']);
    const fullReason = reason || 'Your IP address is not allowed by active IP & Site-to-Site VPN security rules.';
    if (isApi || acceptsJson) {
        void reply.code(403).send({
            error: `IP Address Not Allowed: ${fullReason}`,
            code: 'IP_ADDRESS_NOT_ALLOWED',
            clientIp,
        });
        return;
    }
    if (isHtmx) {
        void reply
            .code(403)
            .type('text/html; charset=utf-8')
            .send(`<div class="bh-alert bh-alert-error" role="alert">IP Address Not Allowed: ${escapeHtmlText(fullReason)}</div>`);
        return;
    }
    const hasSession = Boolean(req.cmsSession);
    void reply.code(403).view('errors/error.njk', {
        title: `IP Address Not Allowed · ${PRODUCT_NAME}`,
        statusCode: 403,
        errorHeading: 'IP Address Not Allowed',
        message: `Access from ${clientIp} was blocked. ${fullReason}`,
        returnHref: hasSession ? (req.cmsSession?.role === 'super_admin' ? '/super-admin' : '/admin/users') : '/login',
        returnLabel: hasSession ? 'Retry Request' : 'Return to Sign In',
    });
}
export async function enforcePostAuthIpPolicy(req, reply, ctx, admin) {
    if (admin.role === 'super_admin') {
        return { allowed: true, preferredTenantId: null };
    }
    const clientIp = getClientIp(req);
    const authorizedTenants = await getAuthorizedTenants(ctx, admin.id, admin.role);
    const baseIds = authorizedTenants.length > 0 ? authorizedTenants.map((t) => t.tenant_id) : [PRIMARY_TENANT_ID];
    const cookieTenant = String(req.cookies?.[ACTIVE_TENANT_COOKIE] || '').trim();
    const orderedIds = cookieTenant && baseIds.includes(cookieTenant)
        ? [cookieTenant, ...baseIds.filter((id) => id !== cookieTenant)]
        : baseIds;
    let lastReason = 'Your IP address is not in the permitted Static IP, CIDR, or Site-to-Site VPN allowlist.';
    for (const tenantId of orderedIds) {
        const evalRes = await ctx.ipPolicy.evaluate(tenantId, DEFAULT_APP_ID, clientIp);
        if (evalRes.allowed) {
            return { allowed: true, preferredTenantId: tenantId };
        }
        lastReason = evalRes.reason || lastReason;
    }
    clearSessionCookie(req, reply);
    await ctx.audit.log({
        eventType: 'auth.ip_blocked',
        tenantId: orderedIds[0] || null,
        actorEmail: admin.email,
        ipAddress: clientIp,
        summary: `Blocked post-authentication sign-in from IP ${clientIp}: ${lastReason}`,
    });
    sendIpBlockedResponse(req, reply, lastReason, clientIp);
    return { allowed: false };
}
export async function enforceAuthenticatedRequestIpPolicy(req, reply, ctx) {
    const session = req.cmsSession;
    if (!session || session.role === 'super_admin') {
        return true;
    }
    const clientIp = getClientIp(req);
    const tenantInfo = await resolveActiveTenant(req, ctx);
    const tenantId = tenantInfo.activeTenant.tenant_id;
    const evalRes = await ctx.ipPolicy.evaluate(tenantId, DEFAULT_APP_ID, clientIp);
    if (evalRes.allowed) {
        return true;
    }
    await ctx.audit.log({
        eventType: 'ip_policy.blocked',
        tenantId,
        actorEmail: session.email,
        ipAddress: clientIp,
        summary: `Blocked ${req.method} ${req.url.split('?')[0] || '/'} from disallowed IP ${clientIp}: ${evalRes.reason}`,
    });
    sendIpBlockedResponse(req, reply, evalRes.reason, clientIp);
    return false;
}
