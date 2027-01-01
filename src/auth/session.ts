import crypto from 'node:crypto';
import type { DatabaseAdapter } from '../database/types.js';
import { REAUTH_WINDOW_MS, SESSION_TTL_MS } from '../core/constants.js';

export interface ActiveSession {
  idHash: string;
  adminId: number;
  email: string;
  fullName: string;
  role: string;
  csrfToken: string;
  ipAddress: string;
  userAgent: string;
  reauthVerifiedAt: string | null;
  oidcIdToken: string | null;
  activeTenantId: string | null;
  expiresAt: string;
  createdAt: string;
  lastSeenAt: string;
  adminMetaLoaded?: boolean;
  avatarRef?: string | null;
  avatarFileId?: string | null;
  mfaEnabled?: boolean;
  oidcProvider?: string | null;
  directoryAppsJson?: string | null;
  adminUpdatedAt?: string;
}

export function parseUserAgentSummary(ua: string | null | undefined): string {
  const s = String(ua || '').trim();
  if (!s) return 'Unknown device';
  let browser = 'Browser';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/Chrome\//i.test(s) && !/Chromium/i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s) && !/Chrome/i.test(s)) browser = 'Safari';
  else if (/curl/i.test(s)) browser = 'curl';
  let osName = 'Unknown OS';
  if (/iPhone|iPad|iOS/i.test(s)) osName = 'iOS';
  else if (/Android/i.test(s)) osName = 'Android';
  else if (/Windows/i.test(s)) osName = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(s)) osName = 'macOS';
  else if (/Linux/i.test(s)) osName = 'Linux';
  return `${browser} · ${osName}`;
}

export interface SessionSummary {
  idHashPrefix: string;
  ipAddress: string;
  userAgent: string;
  deviceSummary: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  isCurrent: boolean;
  fullHash: string;
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export class SessionService {
  private readonly getDb: () => DatabaseAdapter;

  constructor(getDb: () => DatabaseAdapter) {
    this.getDb = getDb;
  }

  public async create(params: {
    adminId: number;
    ipAddress: string;
    userAgent: string;
    oidcIdToken?: string | null;
    activeTenantId?: string | null;
  }): Promise<{ rawToken: string; sessionIdHash: string; csrfToken: string; expiresAt: string }> {
    const db = this.getDb();
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const sessionIdHash = hashSessionToken(rawToken);
    const csrfToken = crypto.randomBytes(32).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();

    await db.query(
      `INSERT INTO ${db.table('sessions')}
        (id, admin_id, csrf_token, ip_address, user_agent, reauth_verified_at, oidc_id_token, active_tenant_id, expires_at, created_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL)`,
      [
        sessionIdHash,
        params.adminId,
        csrfToken,
        params.ipAddress.slice(0, 64),
        params.userAgent.slice(0, 255),
        params.oidcIdToken ? params.oidcIdToken.slice(0, 4096) : null,
        params.activeTenantId || null,
        expiresAt,
        now.toISOString(),
        now.toISOString(),
      ]
    );

    return { rawToken, sessionIdHash, csrfToken, expiresAt };
  }

  public async validate(rawToken: string | undefined): Promise<ActiveSession | null> {
    if (!rawToken || rawToken.length < 24) return null;
    const db = this.getDb();
    const idHash = hashSessionToken(rawToken);
    const sessionsTbl = db.table('sessions');
    const adminsTbl = db.table('administrators');

    let res: {
      rows: Array<{
        id: string;
        admin_id: number;
        csrf_token: string;
        ip_address: string;
        user_agent: string;
        reauth_verified_at: string | null;
        oidc_id_token: string | null;
        active_tenant_id?: string | null;
        expires_at: string;
        created_at: string;
        last_seen_at: string;
        revoked_at: string | null;
        email: string;
        full_name: string;
        role: string;
        status: string;
        avatar_ref?: string | null;
        avatar_file_id?: string | null;
        mfa_enabled?: number;
        oidc_provider?: string | null;
        directory_apps_json?: string | null;
        admin_updated_at?: string;
      }>;
    };
    let adminMetaLoaded = false;
    try {
      res = await db.query(
        `SELECT s.id, s.admin_id, s.csrf_token, s.ip_address, s.user_agent, s.reauth_verified_at,
                s.oidc_id_token, s.active_tenant_id, s.expires_at, s.created_at, s.last_seen_at, s.revoked_at,
                a.email, a.full_name, a.role, a.status,
                a.avatar_ref, a.avatar_file_id, COALESCE(a.mfa_enabled, 0) AS mfa_enabled,
                a.oidc_provider, a.directory_apps_json, a.updated_at AS admin_updated_at
           FROM ${sessionsTbl} s
           JOIN ${adminsTbl} a ON a.id = s.admin_id
          WHERE s.id = ?
          LIMIT 1`,
        [idHash]
      );
      adminMetaLoaded = true;
    } catch {
      try {
        res = await db.query(
          `SELECT s.id, s.admin_id, s.csrf_token, s.ip_address, s.user_agent, s.reauth_verified_at,
                  s.oidc_id_token, s.active_tenant_id, s.expires_at, s.created_at, s.last_seen_at, s.revoked_at,
                  a.email, a.full_name, a.role, a.status
             FROM ${sessionsTbl} s
             JOIN ${adminsTbl} a ON a.id = s.admin_id
            WHERE s.id = ?
            LIMIT 1`,
          [idHash]
        );
      } catch {
        res = await db.query(
          `SELECT s.id, s.admin_id, s.csrf_token, s.ip_address, s.user_agent, s.reauth_verified_at,
                  s.oidc_id_token, s.expires_at, s.created_at, s.last_seen_at, s.revoked_at,
                  a.email, a.full_name, a.role, a.status
             FROM ${sessionsTbl} s
             JOIN ${adminsTbl} a ON a.id = s.admin_id
            WHERE s.id = ?
            LIMIT 1`,
          [idHash]
        );
      }
    }

    const row = res.rows[0];
    if (!row) return null;
    if (row.revoked_at) return null;
    if (row.status !== 'active') return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await this.revokeByHash(idHash);
      return null;
    }

    // Update last_seen_at at most once per minute to reduce DB write churn
    if (Date.now() - new Date(row.last_seen_at).getTime() > 60_000) {
      await db.query(
        `UPDATE ${sessionsTbl} SET last_seen_at = ? WHERE id = ?`,
        [new Date().toISOString(), idHash]
      );
    }

    return {
      idHash: row.id,
      adminId: Number(row.admin_id),
      email: row.email,
      fullName: row.full_name,
      role: row.role,
      csrfToken: row.csrf_token,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      reauthVerifiedAt: row.reauth_verified_at,
      oidcIdToken: row.oidc_id_token || null,
      activeTenantId: row.active_tenant_id || null,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      ...(adminMetaLoaded
        ? {
            adminMetaLoaded: true,
            avatarRef: row.avatar_ref ?? null,
            avatarFileId: row.avatar_file_id ?? null,
            mfaEnabled: Boolean(row.mfa_enabled),
            oidcProvider: row.oidc_provider ?? null,
            directoryAppsJson: row.directory_apps_json ?? null,
            adminUpdatedAt: row.admin_updated_at || '',
          }
        : {}),
    };
  }

  public async setActiveTenant(sessionIdHash: string, tenantId: string | null): Promise<void> {
    const db = this.getDb();
    try {
      await db.query(
        `UPDATE ${db.table('sessions')} SET active_tenant_id = ? WHERE id = ?`,
        [tenantId || null, sessionIdHash]
      );
    } catch {
      // Migration 0005 may not exist in early test fixtures
    }
  }

  public isReauthFresh(session: ActiveSession): boolean {
    if (!session.reauthVerifiedAt) return false;
    return Date.now() - new Date(session.reauthVerifiedAt).getTime() <= REAUTH_WINDOW_MS;
  }

  public async markReauthVerified(sessionIdHash: string): Promise<void> {
    const db = this.getDb();
    await db.query(
      `UPDATE ${db.table('sessions')} SET reauth_verified_at = ? WHERE id = ?`,
      [new Date().toISOString(), sessionIdHash]
    );
  }

  public async revokeByHash(sessionIdHash: string): Promise<void> {
    const db = this.getDb();
    await db.query(
      `UPDATE ${db.table('sessions')} SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
      [new Date().toISOString(), sessionIdHash]
    );
  }

  public async revokeOtherSessions(adminId: number, keepHash: string): Promise<number> {
    const db = this.getDb();
    const res = await db.query(
      `UPDATE ${db.table('sessions')} SET revoked_at = ? WHERE admin_id = ? AND id <> ? AND revoked_at IS NULL`,
      [new Date().toISOString(), adminId, keepHash]
    );
    return res.affectedRows;
  }

  public async revokeAllSessions(adminId: number): Promise<number> {
    const db = this.getDb();
    const res = await db.query(
      `UPDATE ${db.table('sessions')} SET revoked_at = ? WHERE admin_id = ? AND revoked_at IS NULL`,
      [new Date().toISOString(), adminId]
    );
    return res.affectedRows;
  }

  public async listForAdmin(adminId: number, currentHash: string): Promise<SessionSummary[]> {
    const db = this.getDb();
    const now = new Date().toISOString();
    const res = await db.query<{
      id: string;
      ip_address: string;
      user_agent: string;
      created_at: string;
      last_seen_at: string;
      expires_at: string;
    }>(
      `SELECT id, ip_address, user_agent, created_at, last_seen_at, expires_at
         FROM ${db.table('sessions')}
        WHERE admin_id = ? AND revoked_at IS NULL AND expires_at > ?
        ORDER BY last_seen_at DESC`,
      [adminId, now]
    );
    return res.rows.map((r) => ({
      idHashPrefix: r.id.slice(0, 10),
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      deviceSummary: parseUserAgentSummary(r.user_agent),
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      expiresAt: r.expires_at,
      isCurrent: r.id === currentHash,
      fullHash: r.id,
    }));
  }

  public async pruneExpired(): Promise<void> {
    const db = this.getDb();
    await db.query(
      `DELETE FROM ${db.table('sessions')} WHERE expires_at <= ? OR revoked_at IS NOT NULL`,
      [new Date().toISOString()]
    );
  }
}
