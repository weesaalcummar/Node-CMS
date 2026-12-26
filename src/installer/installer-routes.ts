import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import {
  CMS_VERSION,
  PRODUCT_NAME,
  SUPPORTED_LANGUAGES,
  SUPPORTED_TIMEZONES,
} from '../core/constants.js';
import { runSystemChecks } from '../installer/checks.js';
import {
  ensurePreAuthCsrfCookie,
  extractCsrfFromRequest,
  verifyPreAuthCsrf,
} from '../middleware/security.js';

import { InstallerDiagnosticError } from './installer-service.js';

export function registerInstallerRoutes(app: FastifyInstance, ctx: AppContext): void {
  const allowSqliteDriver = () => process.env.BH_ALLOW_SQLITE_TEST === 'true';

  app.get('/install', async (req, reply) => {
    if (ctx.configStore.isInstalled()) {
      return reply.redirect('/login');
    }
    const csrfToken = ensurePreAuthCsrfCookie(req, reply, ctx.configStore.getSessionSecret());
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
    const secret = ctx.configStore.getSessionSecret();
    ensurePreAuthCsrfCookie(req, reply, secret);
    if (!verifyPreAuthCsrf(req, req.cookies?.['bh_cms_csrf'], extractCsrfFromRequest(req), secret)) {
      return reply.code(403).view('installer/partials/db-test.njk', {
        ok: false,
        error: 'Your session expired. Please refresh the page and try again.',
      });
    }

    try {
      const body = (req.body || {}) as Record<string, unknown>;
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
    } catch (err) {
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

  app.post('/install/execute', async (req, reply) => {
    if (ctx.configStore.isInstalled()) {
      return reply.code(403).send({ ok: false, error: 'CMS is already installed.' });
    }
    const secret = ctx.configStore.getSessionSecret();
    ensurePreAuthCsrfCookie(req, reply, secret);
    if (!verifyPreAuthCsrf(req, req.cookies?.['bh_cms_csrf'], extractCsrfFromRequest(req), secret)) {
      return reply.code(403).send({
        ok: false,
        error: 'Your security token expired. Please refresh the page and try again.',
      });
    }

    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const requestedDriver = String(body.db_driver ?? body.driver ?? 'mariadb');
      if (requestedDriver === 'sqlite' && !allowSqliteDriver()) {
        return reply.code(400).send({
          ok: false,
          error: 'Only MariaDB / MySQL databases are supported for production installation.',
        });
      }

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
          adminPath: body.admin_path ?? body.adminPath ?? '/',
          timezone: body.timezone ?? 'UTC',
          language: body.language ?? 'en',
        },
        admin: {
          fullName: body.admin_name ?? body.fullName,
          email: body.admin_email ?? body.email,
          password: body.admin_password ?? body.password,
          confirmPassword: body.admin_password_confirm ?? body.confirmPassword,
        },
      });
      return reply.send({ ok: true, ...result });
    } catch (err) {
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
