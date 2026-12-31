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

    // Split OR predicate into two parallel indexed lookups (avoids index_merge sort_union
    // and prevents unrelated email/IP failures from falsely combining into a lockout).
    const [emailRes, ipRes] = await Promise.all([
      db.query<{ cnt: number; oldest: string | null }>(
        `SELECT COUNT(*) AS cnt, MIN(attempted_at) AS oldest
           FROM ${db.table('login_attempts')}
          WHERE email = ?
            AND succeeded = 0
            AND attempted_at >= ?`,
        [normEmail, cutoff]
      ),
      db.query<{ cnt: number; oldest: string | null }>(
        `SELECT COUNT(*) AS cnt, MIN(attempted_at) AS oldest
           FROM ${db.table('login_attempts')}
          WHERE ip_address = ?
            AND succeeded = 0
            AND attempted_at >= ?`,
        [ipAddress, cutoff]
      ),
    ]);

    const emailCnt = Number(emailRes.rows[0]?.cnt ?? 0);
    const ipCnt = Number(ipRes.rows[0]?.cnt ?? 0);
    const count = Math.max(emailCnt, ipCnt);
    if (count >= LOGIN_MAX_ATTEMPTS) {
      const oldestRaw = emailCnt >= ipCnt ? emailRes.rows[0]?.oldest : ipRes.rows[0]?.oldest;
      const oldest = oldestRaw ? new Date(oldestRaw).getTime() : Date.now();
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
    const safeIp = ipAddress.slice(0, 64);

    if (succeeded) {
      // Disjoint succeeded predicates (insert succeeded=1, delete succeeded=0) run concurrently
      await Promise.all([
        db.query(
          `INSERT INTO ${db.table('login_attempts')} (email, ip_address, succeeded, attempted_at)
           VALUES (?, ?, 1, ?)`,
          [normEmail, safeIp, new Date().toISOString()]
        ),
        db.query(
          `DELETE FROM ${db.table('login_attempts')} WHERE email = ? AND ip_address = ? AND succeeded = 0`,
          [normEmail, safeIp]
        ),
      ]);
      return;
    }

    await db.query(
      `INSERT INTO ${db.table('login_attempts')} (email, ip_address, succeeded, attempted_at)
       VALUES (?, ?, 0, ?)`,
      [normEmail, safeIp, new Date().toISOString()]
    );
  }
}
