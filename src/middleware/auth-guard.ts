import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { SESSION_COOKIE_NAME } from '../core/constants.js';
import { AuthError } from '../core/errors.js';
import {
  extractCsrfFromRequest,
  isSameOriginRequest,
  verifyCsrfToken,
} from './security.js';

export async function attachSessionIfPresent(req: FastifyRequest, ctx: AppContext): Promise<void> {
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
  } catch {
    req.cmsSession = null;
  }
}

export function requireAuth(req: FastifyRequest, reply: FastifyReply, ctx: AppContext): boolean {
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

export function requireValidCsrf(req: FastifyRequest, expectedToken: string | undefined): void {
  if (!isSameOriginRequest(req)) {
    throw new AuthError('Cross-origin request rejected.', 403);
  }
  const provided = extractCsrfFromRequest(req);
  if (!verifyCsrfToken(expectedToken, provided)) {
    throw new AuthError('Invalid or missing security token (CSRF). Please refresh and try again.', 403);
  }
}
