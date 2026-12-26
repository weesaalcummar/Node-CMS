import crypto from 'node:crypto';
import type { AppContext } from '../core/app-context.js';
import type { PluginManifest } from './plugin-validator.js';
import { hasPermission } from './rbac-service.js';

export interface MandatoryCmsServiceContract {
  key: string;
  label: string;
  cmsInterface: string;
}

export const MANDATORY_CMS_SERVICES: MandatoryCmsServiceContract[] = [
  { key: 'identity', label: 'Identity / Users', cmsInterface: 'CMS Accounts & OIDC Identity' },
  { key: 'authorization', label: 'Authorization / RBAC', cmsInterface: 'CMS Authorization Framework' },
  { key: 'storage', label: 'Files & Media', cmsInterface: 'CMS Storage & Media Management' },
  { key: 'search', label: 'Search & Indexing', cmsInterface: 'Universal Search & Indexing' },
  { key: 'analytics', label: 'Analytics Pipeline', cmsInterface: 'Universal Analytics' },
  { key: 'communication', label: 'Messaging', cmsInterface: 'Communication Center' },
  { key: 'quota', label: 'Quotas & Entitlements', cmsInterface: 'Quota & Metering Service' },
  { key: 'api', label: 'REST API & Webhooks', cmsInterface: 'Universal REST API & Webhook Gateway' },
  { key: 'tenantContext', label: 'Tenant Isolation', cmsInterface: 'Core Tenant Context Service' },
];

export const APPROVED_CATALOG_MANIFESTS: Record<string, PluginManifest> = {
  'bh-content-blocks': {
    pluginId: 'bh-content-blocks',
    name: 'BasketHunt Content Blocks',
    version: '1.0.0',
    author: 'BasketHunt',
    description: 'Structured public content & SEO resource publisher using CMS Storage & Public Gateway.',
    requiresRestart: false,
    servicesUsed: ['storage', 'search', 'analytics'],
    permissions: ['bh_content_blocks:read', 'bh_content_blocks:publish'],
    apiCapabilities: [
      {
        operationId: 'bh_content_blocks.list',
        method: 'GET',
        path: '/api/v1/plugins/bh-content-blocks/list',
        permission: 'bh_content_blocks:read',
        enabled: true,
        description: 'List published structured content blocks for the active tenant.',
      },
      {
        operationId: 'bh_content_blocks.publish',
        method: 'POST',
        path: '/api/v1/plugins/bh-content-blocks/publish',
        permission: 'bh_content_blocks:publish',
        enabled: true,
        description: 'Publish a tenant-scoped content block through CMS Public Content Gateway.',
      },
    ],
  },
  'bh-catalog-core': {
    pluginId: 'bh-catalog-core',
    name: 'BasketHunt Catalog Manager',
    version: '1.0.0',
    author: 'BasketHunt',
    description: 'Reusable catalog module adhering strictly to CMS identity, quota, and REST API contracts.',
    requiresRestart: false,
    servicesUsed: ['identity', 'storage', 'search', 'quota', 'analytics'],
    permissions: ['bh_catalog_core:read', 'bh_catalog_core:write'],
    apiCapabilities: [
      {
        operationId: 'bh_catalog_core.items',
        method: 'GET',
        path: '/api/v1/plugins/bh-catalog-core/items',
        permission: 'bh_catalog_core:read',
        enabled: true,
        description: 'Retrieve tenant-isolated catalog items via CMS Universal Search.',
      },
      {
        operationId: 'bh_catalog_core.create',
        method: 'POST',
        path: '/api/v1/plugins/bh-catalog-core/create',
        permission: 'bh_catalog_core:write',
        enabled: true,
        description: 'Create or update a catalog item with quota & entitlement enforcement.',
      },
    ],
  },
};

function normalizePermissionCode(raw: string): string | null {
  const cleaned = String(raw || '').trim();
  if (!/^[a-z0-9_.-]+(:[a-z0-9_.-]+)+$/i.test(cleaned)) return null;
  if (cleaned.toLowerCase().startsWith('platform:')) return null;
  return cleaned.slice(0, 96);
}

/**
 * Registers declared plugin permissions (never self-granted!) and explicit API operations.
 */
export async function registerPluginCapabilities(
  ctx: AppContext,
  manifest: PluginManifest,
  active: boolean
): Promise<{ permissionsRegistered: number; operationsRegistered: number }> {
  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  let permissionsRegistered = 0;
  let operationsRegistered = 0;

  const permList = new Set<string>(manifest.permissions || []);
  for (const cap of manifest.apiCapabilities || []) {
    if (cap.permission) permList.add(cap.permission);
  }

  for (const rawCode of permList) {
    const code = normalizePermissionCode(rawCode);
    if (!code) continue;
    const exists = await db.query<{ code: string }>(
      `SELECT code FROM ${db.table('permissions')} WHERE code = ? LIMIT 1`,
      [code]
    );
    if (exists.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('permissions')} (code, label, resource, scope) VALUES (?, ?, ?, 'tenant')`,
        [code, `${manifest.name}: ${code}`, manifest.pluginId.slice(0, 48)]
      );
      permissionsRegistered += 1;
    }
  }

  for (const cap of manifest.apiCapabilities || []) {
    const opId = String(cap.operationId || '').trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
    const permCode = normalizePermissionCode(cap.permission || '') || `${manifest.pluginId}:read`;
    const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(String(cap.method || '').toUpperCase())
      ? String(cap.method).toUpperCase()
      : 'GET';
    const seg = opId.split('.').pop() || opId;
    const normalizedPath = cap.path && cap.path.startsWith('/api/v1/')
      ? cap.path.slice(0, 160)
      : `/api/v1/plugins/${manifest.pluginId}/${seg}`;

    if (!opId) continue;

    const enabledVal = active && cap.enabled ? 1 : 0;
    const existingOp = await db.query<{ operation_id: string }>(
      `SELECT operation_id FROM ${db.table('api_operations')} WHERE operation_id = ? LIMIT 1`,
      [opId]
    );
    if (existingOp.rows[0]) {
      await db.query(
        `UPDATE ${db.table('api_operations')}
            SET method = ?, path = ?, permission_code = ?, enabled = ?, description = ?, updated_at = ?
          WHERE operation_id = ?`,
        [method, normalizedPath, permCode, enabledVal, (cap.description || '').slice(0, 255) || null, now, opId]
      );
    } else {
      await db.query(
        `INSERT INTO ${db.table('api_operations')}
          (operation_id, plugin_id, method, path, permission_code, enabled, rate_limit_rpm, idempotent, description, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 60, ?, ?, ?)`,
        [opId, manifest.pluginId, method, normalizedPath, permCode, enabledVal, method === 'GET' ? 1 : 0, (cap.description || '').slice(0, 255) || null, now]
      );
    }
    operationsRegistered += 1;
  }

  return { permissionsRegistered, operationsRegistered };
}

export async function setPluginOperationsStatus(
  ctx: AppContext,
  pluginId: string,
  active: boolean
): Promise<void> {
  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  if (!active) {
    await db.query(
      `UPDATE ${db.table('api_operations')} SET enabled = 0, updated_at = ? WHERE plugin_id = ?`,
      [now, pluginId]
    );
    return;
  }

  const pluginRes = await db.query<{ manifest_json: string | null }>(
    `SELECT manifest_json FROM ${db.table('plugins')} WHERE plugin_id = ? LIMIT 1`,
    [pluginId]
  );
  const manifestRaw = pluginRes.rows[0]?.manifest_json;
  if (manifestRaw) {
    try {
      const manifest = JSON.parse(manifestRaw) as PluginManifest;
      for (const cap of manifest.apiCapabilities || []) {
        await db.query(
          `UPDATE ${db.table('api_operations')} SET enabled = ?, updated_at = ? WHERE plugin_id = ? AND operation_id = ?`,
          [cap.enabled ? 1 : 0, now, pluginId, cap.operationId]
        );
      }
      return;
    } catch {
      // Fallback below
    }
  }

  await db.query(
    `UPDATE ${db.table('api_operations')} SET enabled = 1, updated_at = ? WHERE plugin_id = ?`,
    [now, pluginId]
  );
}

export async function executeGovernedPluginOperation(
  ctx: AppContext,
  params: {
    pluginId: string;
    operationSegment: string;
    method: string;
    caller: {
      tenantId: string;
      authType: 'api_key' | 'session';
      actor: string;
      adminId?: number;
      role?: string;
      scopes?: string[];
    };
    payload?: Record<string, unknown>;
    idempotencyKey?: string;
  }
): Promise<{ ok: true; statusCode: number; body: Record<string, unknown> } | { ok: false; statusCode: number; error: string }> {
  const db = ctx.dbManager.get();
  const pluginRes = await db.query<{ plugin_id: string; name: string; version: string; status: string; compliance_status: string }>(
    `SELECT plugin_id, name, version, status, compliance_status
       FROM ${db.table('plugins')}
      WHERE plugin_id = ?
      LIMIT 1`,
    [params.pluginId]
  );
  const plugin = pluginRes.rows[0];
  if (!plugin) {
    return { ok: false, statusCode: 404, error: `Plugin "${params.pluginId}" is not installed.` };
  }
  if (plugin.status !== 'active' || plugin.compliance_status !== 'verified') {
    return { ok: false, statusCode: 403, error: `Plugin "${params.pluginId}" is ${plugin.status} (${plugin.compliance_status}) and cannot execute API operations.` };
  }

  const opsRes = await db.query<{
    operation_id: string;
    method: string;
    path: string;
    permission_code: string;
    enabled: number;
    rate_limit_rpm: number;
  }>(
    `SELECT operation_id, method, path, permission_code, enabled, rate_limit_rpm
       FROM ${db.table('api_operations')}
      WHERE plugin_id = ?`,
    [params.pluginId]
  );

  const methodUpper = params.method.toUpperCase();
  const matchedOp = opsRes.rows.find((op) => {
    const tail = op.path.split('/').pop() || '';
    return op.method.toUpperCase() === methodUpper && (tail === params.operationSegment || op.operation_id === params.operationSegment);
  });

  if (!matchedOp) {
    return { ok: false, statusCode: 404, error: `Operation "${methodUpper} ${params.operationSegment}" is not explicitly exposed by "${params.pluginId}".` };
  }
  if (matchedOp.enabled !== 1) {
    return { ok: false, statusCode: 403, error: `Operation "${matchedOp.operation_id}" is explicitly disabled.` };
  }

  // Permission check (API key scopes or RBAC session permission)
  let permitted = false;
  if (params.caller.authType === 'api_key') {
    const scopes = params.caller.scopes || [];
    permitted = scopes.includes('platform:super:all') || scopes.includes(matchedOp.permission_code);
  } else if (typeof params.caller.adminId === 'number' && params.caller.role) {
    permitted = await hasPermission(
      ctx,
      params.caller.adminId,
      params.caller.role,
      matchedOp.permission_code,
      params.caller.tenantId
    );
  }
  if (!permitted) {
    return {
      ok: false,
      statusCode: 403,
      error: `Forbidden: caller lacks required permission "${matchedOp.permission_code}" for ${matchedOp.operation_id}.`,
    };
  }

  // Quota check (PDF Sec 11.2 / 11.3)
  const periodMonth = new Date().toISOString().slice(0, 7);
  const quotaRes = await db.query<{ policy_mode: string; limit_value: number | null; exhaustion_action: string }>(
    `SELECT policy_mode, limit_value, exhaustion_action
       FROM ${db.table('quota_policies')}
      WHERE tenant_id = ? AND resource_key = 'api_requests'
      LIMIT 1`,
    [params.caller.tenantId]
  );
  const quota = quotaRes.rows[0];
  if (quota && quota.policy_mode !== 'unlimited' && quota.limit_value !== null) {
    const usedRes = await db.query<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS total
         FROM ${db.table('usage_events')}
        WHERE tenant_id = ? AND resource_key = 'api_requests' AND period_month = ?`,
      [params.caller.tenantId, periodMonth]
    );
    const currentUsage = Number(usedRes.rows[0]?.total || 0);
    if (currentUsage >= Number(quota.limit_value) && quota.exhaustion_action === 'block') {
      return { ok: false, statusCode: 429, error: 'Tenant API request quota exhausted.' };
    }
  }

  const now = new Date().toISOString();
  const idemKey = params.idempotencyKey
    ? `${params.caller.tenantId}:${matchedOp.operation_id}:${params.idempotencyKey}`.slice(0, 96)
    : `api_${crypto.randomBytes(12).toString('hex')}`;
  try {
    await db.query(
      `INSERT INTO ${db.table('usage_events')} (idempotency_key, tenant_id, app_id, resource_key, amount, period_month, recorded_at)
       VALUES (?, ?, 'app_central_cms', 'api_requests', 1, ?, ?)`,
      [idemKey, params.caller.tenantId, periodMonth, now]
    );
  } catch {
    // Idempotent duplicate key does not double-count usage
  }

  await db.query(
    `INSERT INTO ${db.table('analytics_events')} (event_id, event_name, tenant_id, app_id, actor_ref, payload_json, created_at)
     VALUES (?, 'api_operation_completed', ?, 'app_central_cms', ?, ?, ?)`,
    [
      `evt_${crypto.randomBytes(8).toString('hex')}`,
      params.caller.tenantId,
      params.caller.actor,
      JSON.stringify({ pluginId: plugin.plugin_id, operationId: matchedOp.operation_id, method: methodUpper, status: 200 }),
      now,
    ]
  );

  // Scoped CMS service execution summary
  let items: unknown[] = [];
  if (methodUpper === 'GET') {
    const srch = await db.query(
      `SELECT entry_id, resource_type, title, visibility, updated_at
         FROM ${db.table('search_index_entries')}
        WHERE tenant_id = ?
        ORDER BY id DESC
        LIMIT 20`,
      [params.caller.tenantId]
    );
    items = srch.rows;
  }

  return {
    ok: true,
    statusCode: 200,
    body: {
      ok: true,
      pluginId: plugin.plugin_id,
      pluginVersion: plugin.version,
      operationId: matchedOp.operation_id,
      tenantId: params.caller.tenantId,
      executedBy: params.caller.actor,
      timestamp: now,
      ...(methodUpper === 'GET' ? { items } : { accepted: true, payload: params.payload || {} }),
    },
  };
}
