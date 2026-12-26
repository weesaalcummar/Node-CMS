import type { DatabaseAdapter } from '../database/types.js';
import { LOGIN_LOCKOUT_WINDOW_MS, LOGIN_MAX_ATTEMPTS } from '../core/constants.js';

export class LoginRateLimiter {
  private readonly getDb: () => DatabaseAdapter;

  constructor(getDb: () => DatabaseAdapter) {
    this.getDb = getDb;
  }

  public async check(email: string, ipAddress: string): Promise<{ allowed: boolean; remaining: number; retryAfterSec: number }> {
    const db = this.getDb();
    const cutoff = new Date(Date.now() - LOGIN_LOCKOUT_WINDOW_MS).toISOString();
    const normEmail = email.trim().toLowerCase();

    const res = await db.query<{ cnt: number; oldest: string | null }>(
      `SELECT COUNT(*) AS cnt, MIN(attempted_at) AS oldest
         FROM ${db.table('login_attempts')}
        WHERE (email = ? OR ip_address = ?)
          AND succeeded = 0
          AND attempted_at >= ?`,
      [normEmail, ipAddress, cutoff]
    );

    const count = Number(res.rows[0]?.cnt ?? 0);
    if (count >= LOGIN_MAX_ATTEMPTS) {
      const oldest = res.rows[0]?.oldest ? new Date(res.rows[0].oldest).getTime() : Date.now();
      const retryAfterMs = Math.max(1000, oldest + LOGIN_LOCKOUT_WINDOW_MS - Date.now());
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, LOGIN_MAX_ATTEMPTS - count),
      retryAfterSec: 0,
    };
  }

  public async record(email: string, ipAddress: string, succeeded: boolean): Promise<void> {
    const db = this.getDb();
    const normEmail = email.trim().toLowerCase();
    await db.query(
      `INSERT INTO ${db.table('login_attempts')} (email, ip_address, succeeded, attempted_at)
       VALUES (?, ?, ?, ?)`,
      [normEmail, ipAddress.slice(0, 64), succeeded ? 1 : 0, new Date().toISOString()]
    );

    // Clear recent failed attempts on successful login for this email+ip pair
    if (succeeded) {
      await db.query(
        `DELETE FROM ${db.table('login_attempts')} WHERE email = ? AND ip_address = ? AND succeeded = 0`,
        [normEmail, ipAddress.slice(0, 64)]
      );
    }
  }
}
