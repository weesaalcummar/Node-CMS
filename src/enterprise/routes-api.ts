import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { CMS_VERSION, PRODUCT_ID } from '../core/constants.js';
import { getOperatingMode, resolveActiveTenant } from './enterprise-context.js';
import { executeGovernedPluginOperation } from './plugin-sdk.js';
import { hasPermission } from './rbac-service.js';

interface ApiCaller {
  ok: boolean;
  tenantId: string;
  actor: string;
  authType: 'api_key' | 'session';
  scopes?: string[];
  adminId?: number;
  role?: string;
}

async function resolveApiCaller(req: FastifyRequest, ctx: AppContext): Promise<ApiCaller | null> {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) {
    const rawKey = auth.slice(7).trim();
    if (!rawKey) return null;
    const keyHash = crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
    const db = ctx.dbManager.get();
    const res = await db.query<{
      key_id: string;
      tenant_id: string;
      name: string;
      scopes_json: string;
      status: string;
      tenant_status: string;
    }>(
      `SELECT k.key_id, k.tenant_id, k.name, k.scopes_json, k.status, t.status AS tenant_status
         FROM ${db.table('api_keys')} k
         JOIN ${db.table('tenants')} t ON t.tenant_id = k.tenant_id
        WHERE k.key_hash = ? LIMIT 1`,
      [keyHash]
    );
    const row = res.rows[0];
    if (!row || row.status !== 'active' || row.tenant_status !== 'active') return null;
    let scopes: string[] = [];
    try {
      const parsed = JSON.parse(row.scopes_json || '[]') as unknown;
      if (Array.isArray(parsed)) scopes = parsed.map((s) => String(s));
    } catch {
      scopes = [];
    }
    await db.query(`UPDATE ${db.table('api_keys')} SET last_used_at = ? WHERE key_id = ?`, [new Date().toISOString(), row.key_id]);
    return { ok: true, tenantId: row.tenant_id, actor: `api_key:${row.name}`, authType: 'api_key', scopes };
  }
  if (req.cmsSession) {
    const t = await resolveActiveTenant(req, ctx);
    if (t.activeTenant.status !== 'active' && req.cmsSession.role !== 'super_admin') return null;
    return {
      ok: true,
      tenantId: t.activeTenant.tenant_id,
      actor: req.cmsSession.email,
      authType: 'session',
      adminId: req.cmsSession.adminId,
      role: req.cmsSession.role,
    };
  }
  return null;
}

async function callerCanAccess(ctx: AppContext, caller: ApiCaller, permissionCode: string): Promise<boolean> {
  if (caller.authType === 'api_key') {
    const scopes = caller.scopes || [];
    return scopes.includes('platform:super:all') || scopes.includes(permissionCode);
  }
  if (typeof caller.adminId === 'number' && caller.role) {
    return hasPermission(ctx, caller.adminId, caller.role, permissionCode, caller.tenantId);
  }
  return false;
}

/**
 * Versioned Universal REST API (/api/v1/*) per PDF Section 17.
 * Strictly tenant-scoped, RBAC-enforced, calls shared CMS services.
 */
export function registerApiRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/v1/health', async (_req, reply) => {
    const mode = await getOperatingMode(ctx);
    return reply.send({
      ok: true,
      product: PRODUCT_ID,
      version: ctx.configStore.getCurrentVersion() || CMS_VERSION,
      operatingMode: mode,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1/tenant', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required (Bearer API key or active session).' });
    if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
      return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
    }
    const db = ctx.dbManager.get();
    const res = await db.query(
      `SELECT tenant_id, name, slug, status, is_primary, created_at FROM ${db.table('tenants')} WHERE tenant_id = ? LIMIT 1`,
      [caller.tenantId]
    );
    return reply.send({ ok: true, data: res.rows[0] || null });
  });

  app.get('/api/v1/application', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required.' });
    if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
      return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
    }
    const db = ctx.dbManager.get();
    const res = await db.query(
      `SELECT app_id, slug, name, description, theme_slug, status
         FROM ${db.table('applications')}
        WHERE app_id = 'app_central_cms' LIMIT 1`
    );
    return reply.send({ ok: true, tenantId: caller.tenantId, data: res.rows[0] || null });
  });

  app.get('/api/v1/applications', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required.' });
    if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
      return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
    }
    const db = ctx.dbManager.get();
    const res = await db.query(
      `SELECT app_id, slug, name, description, theme_slug, status
         FROM ${db.table('applications')}
        WHERE app_id = 'app_central_cms' LIMIT 1`
    );
    return reply.send({ ok: true, tenantId: caller.tenantId, data: res.rows });
  });

  app.get('/api/v1/search', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required.' });
    if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
      return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
    }
    const q = String((req.query as { q?: string }).q || '').trim();
    const db = ctx.dbManager.get();
    const params: unknown[] = [caller.tenantId];
    let sql = `SELECT entry_id, resource_type, resource_id, title, body_text, visibility FROM ${db.table('search_index_entries')} WHERE tenant_id = ?`;
    if (q) {
      sql += ` AND (title LIKE ? OR body_text LIKE ?)`;
      params.push(`%${q}%`, `%${q}%`);
    }
    sql += ` ORDER BY id DESC LIMIT 25`;
    const res = await db.query(sql, params);
    return reply.send({ ok: true, tenantId: caller.tenantId, query: q, data: res.rows });
  });

  app.get('/api/v1/files', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required.' });
    if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
      return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
    }
    const db = ctx.dbManager.get();
    const res = await db.query(
      `SELECT file_id, original_name, mime_type, size_bytes, checksum_sha256, visibility, category, created_at
         FROM ${db.table('storage_files')}
        WHERE tenant_id = ?
        ORDER BY id DESC LIMIT 50`,
      [caller.tenantId]
    );
    return reply.send({ ok: true, tenantId: caller.tenantId, data: res.rows });
  });

  app.post('/api/v1/analytics/events', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required.' });
    if (caller.authType === 'api_key') {
      const scopes = caller.scopes || [];
      if (!scopes.includes('platform:super:all') && !scopes.includes('analytics:write') && !scopes.includes('tenant:app:read')) {
        return reply.code(403).send({ error: 'Forbidden: API key lacks analytics:write scope.' });
      }
    } else if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
      return reply.code(403).send({ error: 'Forbidden.' });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const eventName = String(body.event_name || '').trim();
    if (!eventName || !/^[a-z0-9_.-]{2,64}$/i.test(eventName)) {
      return reply.code(400).send({ error: 'Provide a valid event_name (e.g., product_viewed, feature_used).' });
    }
    const eventId = `evt_${crypto.randomBytes(8).toString('hex')}`;
    const db = ctx.dbManager.get();
    await db.query(
      `INSERT INTO ${db.table('analytics_events')} (event_id, event_name, tenant_id, app_id, actor_ref, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [eventId, eventName, caller.tenantId, String(body.app_id || 'app_central_cms'), caller.actor, JSON.stringify(body.payload || {}), new Date().toISOString()]
    );
    return reply.code(201).send({ ok: true, eventId, tenantId: caller.tenantId });
  });

  app.get('/api/v1/modules', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required.' });
    if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
      return reply.code(403).send({ error: 'Forbidden.' });
    }
    const db = ctx.dbManager.get();
    const res = await db.query(
      `SELECT module_key, module_number, name, contract_version, active_provider, local_status, central_status, health_status, removal_unlocked
         FROM ${db.table('detachable_modules')}
        ORDER BY module_number ASC`
    );
    return reply.send({ ok: true, data: res.rows });
  });

  // Governed Plugin SDK Gateway (PDF Section 17 & 18)
  app.get('/api/v1/plugins/:pluginId/:operation', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required (Bearer API key or active session).' });
    const { pluginId, operation } = req.params as { pluginId: string; operation: string };
    const outcome = await executeGovernedPluginOperation(ctx, {
      pluginId,
      operationSegment: operation,
      method: 'GET',
      caller,
      idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
    });
    if (!outcome.ok) {
      return reply.code(outcome.statusCode).send({ ok: false, error: outcome.error });
    }
    return reply.code(outcome.statusCode).send(outcome.body);
  });

  app.post('/api/v1/plugins/:pluginId/:operation', async (req, reply) => {
    const caller = await resolveApiCaller(req, ctx);
    if (!caller) return reply.code(401).send({ error: 'Authentication required (Bearer API key or active session).' });
    const { pluginId, operation } = req.params as { pluginId: string; operation: string };
    const outcome = await executeGovernedPluginOperation(ctx, {
      pluginId,
      operationSegment: operation,
      method: 'POST',
      caller,
      payload: (req.body || {}) as Record<string, unknown>,
      idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
    });
    if (!outcome.ok) {
      return reply.code(outcome.statusCode).send({ ok: false, error: outcome.error });
    }
    return reply.code(outcome.statusCode).send(outcome.body);
  });
}
