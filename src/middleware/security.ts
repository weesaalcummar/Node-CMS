import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, SESSION_TTL_MS } from '../core/constants.js';

const PREAUTH_CSRF_TTL_MS = 1000 * 60 * 60 * 4;

export function isRequestSecure(req: FastifyRequest): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (proto.includes('https')) return true;
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (process.env.COOKIE_SECURE === 'false') return false;
  return process.env.NODE_ENV === 'production' && req.protocol === 'https';
}

export function resolveCookieOptions(req: FastifyRequest, maxAgeSeconds: number, httpOnly = true) {
  const secure = isRequestSecure(req);
  const envSameSite = String(process.env.COOKIE_SAMESITE || '').toLowerCase();
  const isIframe = String(req.headers['sec-fetch-dest'] || '').toLowerCase() === 'iframe';
  const isCrossSite = String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site';

  let sameSite: 'lax' | 'strict' | 'none' = 'lax';
  if (envSameSite === 'strict') sameSite = 'strict';
  else if (secure && (envSameSite === 'none' || isIframe || isCrossSite)) sameSite = 'none';

  return {
    path: '/',
    httpOnly,
    secure: sameSite === 'none' ? true : secure,
    sameSite,
    maxAge: maxAgeSeconds,
    ...(sameSite === 'none' ? { partitioned: true } : {}),
  };
}

export function setSessionCookie(req: FastifyRequest, reply: FastifyReply, rawToken: string): void {
  const opts = resolveCookieOptions(req, Math.floor(SESSION_TTL_MS / 1000), true);
  reply.setCookie(SESSION_COOKIE_NAME, rawToken, opts);
}

export function clearSessionCookie(req: FastifyRequest, reply: FastifyReply): void {
  const opts = resolveCookieOptions(req, 0, true);
  reply.clearCookie(SESSION_COOKIE_NAME, { ...opts, maxAge: 0 });
}

function signPreAuthToken(secret: string, ts: number, nonce: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`bh-csrf-v1:${ts}:${nonce}`)
    .digest('hex');
}

export function generateSignedCsrfToken(secret: string): string {
  const ts = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const sig = signPreAuthToken(secret, ts, nonce);
  return `${ts}.${nonce}.${sig}`;
}

export function verifySignedCsrfToken(token: string | undefined, secret: string): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [tsRaw, nonce, sig] = parts;
  if (!tsRaw || !nonce || !sig) return false;
  if (!/^\d{10,16}$/.test(tsRaw) || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(sig)) {
    return false;
  }
  const ts = Number(tsRaw);
  const age = Date.now() - ts;
  if (!Number.isFinite(ts) || age < -60_000 || age > PREAUTH_CSRF_TTL_MS) {
    return false;
  }
  const expected = signPreAuthToken(secret, ts, nonce);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function ensurePreAuthCsrfCookie(req: FastifyRequest, reply: FastifyReply, secret?: string): string {
  const existing = req.cookies?.[CSRF_COOKIE_NAME];
  if (existing && (/^[a-f0-9]{64}$/.test(existing) || (secret && verifySignedCsrfToken(existing, secret)))) {
    return existing;
  }
  const token = secret ? generateSignedCsrfToken(secret) : crypto.randomBytes(32).toString('hex');
  const opts = resolveCookieOptions(req, Math.floor(PREAUTH_CSRF_TTL_MS / 1000), true);
  reply.setCookie(CSRF_COOKIE_NAME, token, opts);
  return token;
}

export function verifyCsrfToken(expected: string | undefined, provided: string | undefined): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyPreAuthCsrf(
  req: FastifyRequest,
  expectedCookie: string | undefined,
  provided: string | undefined,
  secret: string
): boolean {
  if (!provided) return false;
  if (!isSameOriginRequest(req)) return false;
  if (expectedCookie && verifyCsrfToken(expectedCookie, provided)) return true;
  // Resilient fallback when a privacy shield or iframe-to-tab transition drops the pre-auth cookie
  return verifySignedCsrfToken(provided, secret);
}

export function extractCsrfFromRequest(req: FastifyRequest): string | undefined {
  const header = req.headers['x-csrf-token'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body._csrf === 'string' && body._csrf.trim()) return body._csrf.trim();
  const query = req.query as Record<string, unknown> | undefined;
  if (query && typeof query._csrf === 'string' && query._csrf.trim()) return query._csrf.trim();
  return undefined;
}

export function resolveTrustProxyConfig(
  raw = process.env.TRUST_PROXY
): boolean | string | string[] | ((address: string, hop: number) => boolean) {
  const val = (raw ?? '').trim();
  if (!val || val.toLowerCase() === 'loopback') return 'loopback';
  const lower = val.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  if (lower === 'true' || lower === 'yes') return 'loopback';
  if (/^\d+$/.test(val)) {
    const maxHops = Math.max(0, Number(val));
    return (_addr: string, hop: number) => hop <= maxHops;
  }
  const list = val.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : 'loopback';
}

export function getClientIp(req: FastifyRequest): string {
  // Rely exclusively on Fastify's req.ip, which honors explicit trustProxy configuration
  // and prevents client-controlled leftmost X-Forwarded-For spoofing (SEC-01).
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/:(80|443)$/, '');
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const clean = addr.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1';
}

function isTrustedProxyRequest(req: FastifyRequest): boolean {
  const tp = (process.env.TRUST_PROXY ?? '').trim().toLowerCase();
  if (tp === 'false' || tp === '0' || tp === 'no') return false;
  const remoteAddr = req.socket?.remoteAddress;
  if (req.ip && remoteAddr && req.ip !== remoteAddr) return true;
  if (isLoopbackAddress(remoteAddr)) return true;
  return false;
}

export function isSameOriginRequest(req: FastifyRequest): boolean {
  const allowedHosts = new Set<string>();
  if (isTrustedProxyRequest(req)) {
    const xfh = String(req.headers['x-forwarded-host'] || '');
    for (const part of xfh.split(',')) {
      if (part.trim()) allowedHosts.add(normalizeHost(part));
    }
  }
  if (req.headers.host) {
    allowedHosts.add(normalizeHost(String(req.headers.host)));
  }
  if (process.env.APP_URL) {
    try {
      allowedHosts.add(normalizeHost(new URL(process.env.APP_URL).host));
    } catch {
      // Ignore malformed APP_URL
    }
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (typeof origin !== 'string' || !origin.trim() || origin.trim().toLowerCase() === 'null') {
      // Reject empty or sandboxed "null" Origin headers (SEC-02).
      return false;
    }
    let originHost: string;
    try {
      originHost = normalizeHost(new URL(origin).host);
    } catch {
      return false;
    }
    if (allowedHosts.size === 0) return false;
    return allowedHosts.has(originHost);
  }

  // No Origin header: reject explicit cross-site browser requests.
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer.trim()) {
    try {
      const refHost = normalizeHost(new URL(referer).host);
      if (allowedHosts.size > 0 && !allowedHosts.has(refHost)) return false;
    } catch {
      return false;
    }
  }

  return true;
}
