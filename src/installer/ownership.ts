import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppPaths } from '../core/paths.js';
import { ensurePrivateDirectories } from '../core/paths.js';

export const INSTALL_SESSION_COOKIE_NAME = 'bh_install_session';
const INSTALL_SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

export function getInstallTokenPath(paths: AppPaths): string {
  return path.join(paths.configDir, 'install-token.txt');
}

export function getInstallSessionPath(paths: AppPaths): string {
  return path.join(paths.configDir, 'install-session.json');
}

/**
 * Automatic first-owner session locking is enabled by default in production
 * (and whenever BH_REQUIRE_INSTALL_SESSION=true) so customers never have to
 * copy or paste a manual 64-character token. The first browser to open /install
 * atomically claims an exclusive, signed HttpOnly session lock; any other
 * browser session is blocked with HTTP 403 until completion or expiry.
 *
 * Explicit hosting-controlled token mode (BH_REQUIRE_INSTALL_TOKEN=true)
 * remains available solely for operators who opt into it via environment variable.
 */
export function isInstallOwnershipRequired(): boolean {
  if (process.env.BH_REQUIRE_INSTALL_TOKEN === 'true') return true;
  if (process.env.BH_REQUIRE_INSTALL_TOKEN === 'false') return false;
  return false;
}

export function isAutoInstallSessionLockEnabled(): boolean {
  if (process.env.BH_REQUIRE_INSTALL_SESSION === 'false') return false;
  if (process.env.BH_REQUIRE_INSTALL_SESSION === 'true') return true;
  if (process.env.BH_REQUIRE_INSTALL_TOKEN === 'false') return false;
  return process.env.NODE_ENV === 'production';
}

/**
 * Ensures a unique 256-bit installation ownership token exists for an uninstalled
 * instance. Only used when an operator explicitly enables BH_REQUIRE_INSTALL_TOKEN=true.
 */
export function ensureInstallToken(paths: AppPaths): { token: string; tokenFile: string; created: boolean } {
  ensurePrivateDirectories(paths);
  const tokenFile = getInstallTokenPath(paths);
  if (fs.existsSync(tokenFile)) {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (/^[a-f0-9]{32,128}$/i.test(existing)) {
      return { token: existing, tokenFile, created: false };
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  const tmpFile = `${tokenFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpFile, `${token}\n`, { mode: 0o600 });
  fs.renameSync(tmpFile, tokenFile);
  return { token, tokenFile, created: true };
}

export function verifyInstallTokenValue(paths: AppPaths, candidateRaw: unknown): boolean {
  if (typeof candidateRaw !== 'string') return false;
  const candidate = candidateRaw.trim();
  if (!candidate || candidate.length < 32 || candidate.length > 128) return false;
  const tokenFile = getInstallTokenPath(paths);
  if (!fs.existsSync(tokenFile)) return false;
  const expected = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!expected) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

interface StoredInstallSession {
  sessionIdHash: string;
  createdAt: number;
  expiresAt: number;
}

function signSessionId(sessionId: string, secret: string): string {
  const mac = crypto.createHmac('sha256', secret).update(`install-session:${sessionId}`).digest('hex');
  return `${sessionId}.${mac}`;
}

function hashSessionId(sessionId: string): string {
  return crypto.createHash('sha256').update(sessionId).digest('hex');
}

function readStoredSession(paths: AppPaths): StoredInstallSession | null {
  const file = getInstallSessionPath(paths);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredInstallSession;
    if (
      !parsed ||
      typeof parsed.sessionIdHash !== 'string' ||
      typeof parsed.expiresAt !== 'number'
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Binds an active installation session to the verified owner, preventing
 * concurrent takeover by another browser session while the session is valid.
 */
export function claimInstallOwnershipSession(
  paths: AppPaths,
  secret: string,
  existingCookie?: string
): { cookieValue: string; sessionId: string } {
  ensurePrivateDirectories(paths);
  const now = Date.now();
  const current = readStoredSession(paths);

  if (existingCookie && current && current.expiresAt > now) {
    const dot = existingCookie.lastIndexOf('.');
    if (dot > 0) {
      const sid = existingCookie.slice(0, dot);
      const expectedCookie = signSessionId(sid, secret);
      const a = Buffer.from(existingCookie, 'utf8');
      const b = Buffer.from(expectedCookie, 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b) && hashSessionId(sid) === current.sessionIdHash) {
        return { cookieValue: existingCookie, sessionId: sid };
      }
    }
  }

  const sessionId = crypto.randomBytes(24).toString('hex');
  const record: StoredInstallSession = {
    sessionIdHash: hashSessionId(sessionId),
    createdAt: now,
    expiresAt: now + INSTALL_SESSION_TTL_MS,
  };
  const file = getInstallSessionPath(paths);
  const tmp = `${file}.${process.pid}.${now}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);

  return { cookieValue: signSessionId(sessionId, secret), sessionId };
}

export function isValidInstallOwnershipSession(
  paths: AppPaths,
  secret: string,
  cookieValue: unknown
): boolean {
  if (typeof cookieValue !== 'string' || !cookieValue.includes('.')) return false;
  const current = readStoredSession(paths);
  if (!current || current.expiresAt <= Date.now()) return false;
  const dot = cookieValue.lastIndexOf('.');
  if (dot <= 0) return false;
  const sid = cookieValue.slice(0, dot);
  const expectedCookie = signSessionId(sid, secret);
  const a = Buffer.from(cookieValue, 'utf8');
  const b = Buffer.from(expectedCookie, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  return hashSessionId(sid) === current.sessionIdHash;
}

/**
 * Atomically claims the exclusive setup session for the first visitor to open
 * /install, or verifies that the caller already holds the active session cookie.
 * Uses exclusive file creation (`wx`) when claiming so concurrent first-time
 * requests cannot both succeed.
 */
export function claimOrVerifyInstallSession(
  paths: AppPaths,
  secret: string,
  existingCookie?: unknown
): { allowed: boolean; cookieValue?: string; claimedNow: boolean } {
  ensurePrivateDirectories(paths);
  const now = Date.now();
  const file = getInstallSessionPath(paths);

  // Fast path: caller already has the valid active cookie
  if (typeof existingCookie === 'string' && isValidInstallOwnershipSession(paths, secret, existingCookie)) {
    return { allowed: true, cookieValue: existingCookie, claimedNow: false };
  }

  // Check if an unexpired session lock already belongs to another browser
  const current = readStoredSession(paths);
  if (current && current.expiresAt > now) {
    return { allowed: false, claimedNow: false };
  }

  // Expired or absent lock: try to atomically claim with exclusive creation.
  // If an expired file exists, remove it first and race safely with `wx`.
  if (current && current.expiresAt <= now) {
    try {
      fs.unlinkSync(file);
    } catch {
      // Another process may have already replaced or removed it
    }
  }

  const sessionId = crypto.randomBytes(24).toString('hex');
  const record: StoredInstallSession = {
    sessionIdHash: hashSessionId(sessionId),
    createdAt: now,
    expiresAt: now + INSTALL_SESSION_TTL_MS,
  };

  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(record, null, 2) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return { allowed: true, cookieValue: signSessionId(sessionId, secret), claimedNow: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      // Lost the atomic race to another concurrent visitor
      return { allowed: false, claimedNow: false };
    }
    throw err;
  }
}

export function clearInstallOwnershipArtifacts(paths: AppPaths): void {
  for (const file of [getInstallTokenPath(paths), getInstallSessionPath(paths)]) {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      // Non-fatal cleanup
    }
  }
}
