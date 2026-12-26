import type { DatabaseAdapter } from '../database/types.js';
import { redactSecrets } from '../core/logger.js';

export interface AuditRecord {
  id: number;
  event_type: string;
  tenant_id: string | null;
  actor_email: string | null;
  ip_address: string;
  summary: string;
  metadata_json: string | null;
  created_at: string;
}

export class AuditService {
  private readonly getDb: () => DatabaseAdapter | null;

  constructor(getDb: () => DatabaseAdapter | null) {
    this.getDb = getDb;
  }

  public async log(params: {
    eventType: string;
    tenantId?: string | null;
    actorEmail?: string | null;
    ipAddress?: string;
    summary: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const db = this.getDb();
    if (!db) return;
    try {
      const safeMeta = params.metadata ? JSON.stringify(redactSecrets(params.metadata)) : null;
      await db.query(
        `INSERT INTO ${db.table('audit_logs')} (event_type, tenant_id, actor_email, ip_address, summary, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          params.eventType.slice(0, 64),
          params.tenantId ? params.tenantId.slice(0, 64) : null,
          params.actorEmail ? params.actorEmail.slice(0, 190) : null,
          (params.ipAddress || 'system').slice(0, 64),
          params.summary.slice(0, 255),
          safeMeta,
          new Date().toISOString(),
        ]
      );
    } catch {
      // Fallback for pre-0003 schema compatibility during early boot/install
      try {
        const safeMeta = params.metadata ? JSON.stringify(redactSecrets(params.metadata)) : null;
        await db.query(
          `INSERT INTO ${db.table('audit_logs')} (event_type, actor_email, ip_address, summary, metadata_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            params.eventType.slice(0, 64),
            params.actorEmail ? params.actorEmail.slice(0, 190) : null,
            (params.ipAddress || 'system').slice(0, 64),
            params.summary.slice(0, 255),
            safeMeta,
            new Date().toISOString(),
          ]
        );
      } catch {
        // Audit write must not crash an active request
      }
    }
  }

  public async listRecent(limit = 50): Promise<AuditRecord[]> {
    const db = this.getDb();
    if (!db) return [];
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const res = await db.query<AuditRecord>(
      `SELECT id, event_type, tenant_id, actor_email, ip_address, summary, metadata_json, created_at
         FROM ${db.table('audit_logs')}
        ORDER BY id DESC
        LIMIT ${safeLimit}`
    );
    return res.rows;
  }

  public async listRecentForTenant(tenantId: string, limit = 50): Promise<AuditRecord[]> {
    const db = this.getDb();
    if (!db) return [];
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const res = await db.query<AuditRecord>(
      `SELECT id, event_type, tenant_id, actor_email, ip_address, summary, metadata_json, created_at
         FROM ${db.table('audit_logs')}
        WHERE tenant_id = ?
        ORDER BY id DESC
        LIMIT ${safeLimit}`,
      [tenantId]
    );
    return res.rows;
  }
}
