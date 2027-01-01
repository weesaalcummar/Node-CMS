import { CMS_VERSION, CSRF_COOKIE_NAME, PRODUCT_NAME, SUPPORTED_LANGUAGES, SUPPORTED_TIMEZONES, } from '../core/constants.js';
import { runSystemChecks } from '../installer/checks.js';
import { generateSignedCsrfToken, verifySignedCsrfToken, resolveCookieOptions, isSameOriginRequest, } from '../middleware/security.js';
import { InstallerDiagnosticError } from './installer-service.js';
import { INSTALL_SESSION_COOKIE_NAME, claimInstallOwnershipSession, claimOrVerifyInstallSession, ensureInstallToken, isAutoInstallSessionLockEnabled, isInstallOwnershipRequired, isValidInstallOwnershipSession, verifyInstallTokenValue, } from './ownership.js';
import { formatFingerprint, parseAndValidateEd25519PublicKey } from '../updater/crypto.js';
import path from 'node:path';
export function registerInstallerRoutes(app, ctx) {
    const allowSqliteDriver = () => process.env.BH_ALLOW_SQLITE_TEST === 'true';
    if (!ctx.configStore.isInstalled() && isInstallOwnershipRequired()) {
        const ensured = ensureInstallToken(ctx.paths);
        if (ensured.created) {
            ctx.logger.info('installer', 'Generated per-installation ownership token', {
                tokenFile: path.relative(ctx.paths.appRoot, ensured.tokenFile) || 'private/config/install-token.txt',
            });
        }
    }
    function hasValidOwnership(req) {
        if (!isAutoInstallSessionLockEnabled() && !isInstallOwnershipRequired())
            return true;
        const cookieVal = req.cookies?.[INSTALL_SESSION_COOKIE_NAME];
        return isValidInstallOwnershipSession(ctx.paths, ctx.configStore.getSessionSecret(), cookieVal);
    }
    function issueToken(req, reply) {
        const token = generateSignedCsrfToken(ctx.configStore.getSessionSecret());
        reply.setCookie(CSRF_COOKIE_NAME, token, resolveCookieOptions(req, 4 * 3600));
        return token;
    }
    function originAllowed(req) {
        return req.headers.origin !== 'null' && req.headers['sec-fetch-site'] !== 'cross-site' && isSameOriginRequest(req);
    }
    const originError = 'Installer origin mismatch. Check APP_URL and the public Host forwarded by the reverse proxy.';
    function checkInstaller(req, requireOwnership = true) {
        if (!originAllowed(req))
            return { code: 'INSTALL_ORIGIN', error: originError };
        const body = req.body;
        // Some proxies drop custom headers. Accept only a signed, unexpired body or header token.
        const token = req.headers['x-csrf-token'] || body?._csrf;
        if (typeof token !== 'string' || !verifySignedCsrfToken(token, ctx.configStore.getSessionSecret())) {
            return { code: 'INSTALL_CSRF', error: 'Installer token expired. Please try again.' };
        }
        if (requireOwnership && !hasValidOwnership(req)) {
            return {
                code: 'INSTALL_OWNERSHIP_REQUIRED',
                error: isInstallOwnershipRequired()
                    ? 'Installation ownership verification required via the configured hosting token.'
                    : 'This installation is currently locked to another active setup session. Open it from the original browser window or wait for the session lock to expire.',
            };
        }
        return null;
    }
    app.post('/install/verify-ownership', async (req, reply) => {
        if (ctx.configStore.isInstalled())
            return reply.code(403).send({ ok: false, error: 'Installer is permanently disabled.' });
        if (!isInstallOwnershipRequired()) {
            return reply.code(404).send({ ok: false, error: 'Manual token verification is disabled. Open /install directly to begin setup.' });
        }
        const failure = checkInstaller(req, false);
        if (failure)
            return reply.code(403).send({ ok: false, ...failure });
        ensureInstallToken(ctx.paths);
        const body = (req.body || {});
        const candidate = body.install_token ?? body.token;
        if (!verifyInstallTokenValue(ctx.paths, candidate)) {
            ctx.logger.warn('installer', 'Invalid installation ownership token attempt');
            return reply.code(403).send({
                ok: false,
                code: 'INSTALL_OWNERSHIP_INVALID',
                error: 'Invalid setup token. Check your hosting-configured installation token and try again.',
            });
        }
        const existingCookie = req.cookies?.[INSTALL_SESSION_COOKIE_NAME];
        const claimed = claimInstallOwnershipSession(ctx.paths, ctx.configStore.getSessionSecret(), existingCookie);
        reply.setCookie(INSTALL_SESSION_COOKIE_NAME, claimed.cookieValue, resolveCookieOptions(req, 2 * 3600));
        ctx.logger.info('installer', 'Installation ownership verified');
        return reply.send({ ok: true, ownershipVerified: true });
    });
    app.get('/install/csrf', async (req, reply) => {
        if (ctx.configStore.isInstalled())
            return reply.code(403).send({ ok: false, error: 'Installer is disabled.' });
        if (!originAllowed(req))
            return reply.code(403).send({ ok: false, code: 'INSTALL_ORIGIN', error: originError });
        if (!hasValidOwnership(req)) {
            return reply.code(403).send({
                ok: false,
                code: 'INSTALL_OWNERSHIP_REQUIRED',
                error: 'This installation is currently locked to another active setup session.',
            });
        }
        return reply.header('Cache-Control', 'private, no-store').send({ csrf: issueToken(req, reply) });
    });
    app.get('/install', async (req, reply) => {
        if (ctx.configStore.isInstalled()) {
            return reply.redirect('/login');
        }
        if (isAutoInstallSessionLockEnabled() && !isInstallOwnershipRequired()) {
            const existingCookie = req.cookies?.[INSTALL_SESSION_COOKIE_NAME];
            const claim = claimOrVerifyInstallSession(ctx.paths, ctx.configStore.getSessionSecret(), existingCookie);
            if (!claim.allowed) {
                ctx.logger.warn('installer', 'Blocked concurrent or unauthorized access to active setup session');
                return reply
                    .code(403)
                    .type('text/html; charset=utf-8')
                    .header('Cache-Control', 'private, no-store')
                    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Setup Locked · ${PRODUCT_NAME}</title></head><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:24px;"><div style="max-width:460px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;box-shadow:0 8px 24px rgba(15,23,42,.06);"><h1 style="margin:0 0 8px;font-size:20px;">Setup Session Locked</h1><p style="margin:0 0 12px;font-size:14px;line-height:1.55;color:#475569;">An installation is already in progress in another browser session. To prevent unauthorized takeover, this installer is temporarily locked to the first active session.</p><p style="margin:0;font-size:13px;line-height:1.5;color:#64748b;">Continue setup in your original browser window. If the session was abandoned, the lock expires automatically after 2 hours.</p></div></body></html>`);
            }
            if (claim.claimedNow && claim.cookieValue) {
                reply.setCookie(INSTALL_SESSION_COOKIE_NAME, claim.cookieValue, resolveCookieOptions(req, 2 * 3600));
                ctx.logger.info('installer', 'Automatically claimed exclusive installation session');
            }
        }
        const csrfToken = issueToken(req, reply);
        const sysChecks = runSystemChecks(ctx.paths);
        const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim();
        const proto = protoHeader === 'https' || protoHeader === 'http' ? protoHeader : req.protocol;
        const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0]?.trim();
        return reply.view('installer/wizard.njk', {
            title: `Install · ${PRODUCT_NAME}`,
            productName: PRODUCT_NAME,
            cmsVersion: CMS_VERSION,
            csrfToken,
            checks: sysChecks.checks,
            hasFailures: sysChecks.hasFailures,
            timezones: SUPPORTED_TIMEZONES,
            languages: SUPPORTED_LANGUAGES,
            suggestedUrl: `${proto}://${host}`,
            allowSqlitePreview: allowSqliteDriver(),
        });
    });
    app.get('/install/checks', async (req, reply) => {
        if (ctx.configStore.isInstalled()) {
            return reply.code(403).send('Installer is disabled.');
        }
        if (!hasValidOwnership(req)) {
            return reply.code(403).send('Installation session is locked to another browser.');
        }
        const sysChecks = runSystemChecks(ctx.paths);
        return reply.view('installer/partials/req-checks.njk', {
            checks: sysChecks.checks,
            hasFailures: sysChecks.hasFailures,
        });
    });
    app.post('/install/test-db', async (req, reply) => {
        if (ctx.configStore.isInstalled()) {
            return reply.code(403).send({ ok: false, error: 'Installer is permanently disabled.' });
        }
        const failure = checkInstaller(req);
        if (failure) {
            return reply.code(403).view('installer/partials/db-test.njk', {
                ok: false,
                ...failure,
            });
        }
        try {
            const body = (req.body || {});
            const requestedDriver = String(body.db_driver || body.driver || 'mariadb');
            if (requestedDriver === 'sqlite' && !allowSqliteDriver()) {
                return reply.code(400).view('installer/partials/db-test.njk', {
                    ok: false,
                    error: 'Only MariaDB / MySQL databases are supported for installation.',
                });
            }
            const info = await ctx.installerService.testDatabaseConnection({
                driver: requestedDriver,
                host: body.db_host ?? body.host,
                port: body.db_port ?? body.port,
                database: body.db_name ?? body.database,
                user: body.db_user ?? body.user,
                password: body.db_password ?? body.password,
                prefix: body.db_prefix ?? body.prefix ?? 'bh_',
                tls: body.db_tls ?? body.tls,
            });
            return reply.view('installer/partials/db-test.njk', {
                ok: true,
                info,
            });
        }
        catch (err) {
            const diagnostic = err instanceof InstallerDiagnosticError ? err.diagnostic : undefined;
            ctx.logger.warn('installer', 'Database preflight test failed', {
                error: err instanceof Error ? err.message : String(err),
                diagnostic,
            });
            return reply.code(400).view('installer/partials/db-test.njk', {
                ok: false,
                error: err instanceof Error ? err.message : 'Unable to connect to database.',
                diagnostic,
            });
        }
    });
    app.post('/install/validate-update-key', async (req, reply) => {
        if (ctx.configStore.isInstalled()) {
            return reply.code(403).send({ ok: false, error: 'Installer is permanently disabled.' });
        }
        const failure = checkInstaller(req);
        if (failure) {
            return reply.code(403).send({
                ok: false,
                ...failure,
            });
        }
        try {
            const body = (req.body || {});
            const parsed = parseAndValidateEd25519PublicKey(String(body.public_key ?? body.publicKey ?? ''));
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
    app.post('/install/execute', async (req, reply) => {
        if (ctx.configStore.isInstalled()) {
            return reply.code(403).send({ ok: false, error: 'CMS is already installed.' });
        }
        const failure = checkInstaller(req);
        if (failure) {
            return reply.code(403).send({
                ok: false,
                ...failure,
            });
        }
        try {
            const body = (req.body || {});
            const requestedDriver = String(body.db_driver ?? body.driver ?? 'mariadb');
            if (requestedDriver === 'sqlite' && !allowSqliteDriver()) {
                return reply.code(400).send({
                    ok: false,
                    error: 'Only MariaDB / MySQL databases are supported for production installation.',
                });
            }
            const hasOrgFields = Boolean(body.organization ||
                body.org_name !== undefined ||
                body.org_slug !== undefined ||
                body.org_email !== undefined);
            const orgPayload = body.organization
                ? body.organization
                : hasOrgFields
                    ? {
                        name: body.org_name,
                        slug: body.org_slug,
                        contactEmail: body.org_email,
                        country: body.org_country,
                        timezone: body.org_timezone ?? body.timezone ?? 'UTC',
                        logoRef: body.org_logo_ref ?? '',
                        contactPhone: body.org_phone ?? '',
                        websiteUrl: body.org_website_url ?? '',
                        description: body.org_description ?? '',
                        address: body.org_address ?? '',
                        defaultLanguage: body.org_language ?? body.language ?? 'en',
                        defaultCurrency: body.org_currency ?? '',
                        operatingMode: body.operating_mode ?? 'single_tenant',
                    }
                    : undefined;
            const updateSecPayload = body.updateSecurity
                ? body.updateSecurity
                : {
                    skip: body.update_key_skip !== false && body.update_key_skip !== 'false' && !body.update_public_key,
                    keyName: body.update_key_name ?? '',
                    description: body.update_key_description ?? '',
                    publicKey: body.update_public_key ?? '',
                    confirmFingerprint: body.update_key_confirm === true ||
                        body.update_key_confirm === 'true' ||
                        body.update_key_confirm === 'yes',
                };
            const result = await ctx.installerService.executeInstall({
                db: {
                    driver: requestedDriver,
                    host: body.db_host ?? body.host,
                    port: body.db_port ?? body.port,
                    database: body.db_name ?? body.database,
                    user: body.db_user ?? body.user,
                    password: body.db_password ?? body.password,
                    prefix: body.db_prefix ?? body.prefix ?? 'bh_',
                    tls: body.db_tls ?? body.tls,
                    allowExistingOverwrite: body.allow_overwrite === 'true' || body.allow_overwrite === 'on' || body.allowExistingOverwrite === true,
                },
                site: {
                    siteName: body.site_name ?? body.siteName,
                    siteUrl: body.site_url ?? body.siteUrl,
                    adminPath: body.admin_path ?? body.adminPath ?? '/super-admin',
                    timezone: body.timezone ?? 'UTC',
                    language: body.language ?? 'en',
                },
                admin: {
                    fullName: body.admin_name ?? body.fullName,
                    email: body.admin_email ?? body.email,
                    password: body.admin_password ?? body.password,
                    confirmPassword: body.admin_password_confirm ?? body.confirmPassword,
                },
                organization: orgPayload,
                updateSecurity: updateSecPayload,
            });
            return reply.send({ ok: true, ...result });
        }
        catch (err) {
            const diagnostic = err instanceof InstallerDiagnosticError ? err.diagnostic : undefined;
            const statusCode = err instanceof InstallerDiagnosticError ? err.statusCode : 400;
            ctx.logger.error('installer', 'Installation attempt failed', {
                error: err instanceof Error ? err.message : String(err),
                diagnostic,
            });
            return reply.code(statusCode).send({
                ok: false,
                error: err instanceof Error ? err.message : 'Installation failed.',
                diagnostic,
            });
        }
    });
}
