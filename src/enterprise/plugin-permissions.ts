import { BoundedTtlMap } from '../core/bounded-cache.js';
import type { DatabaseAdapter } from '../database/types.js';
import { isPluginEnabledForTenant } from './plugin-hardening.js';

export const STANDARD_PLUGIN_PERMISSIONS = [
  { code: 'view', label: 'View', description: 'Read plugin pages and records.' },
  { code: 'create', label: 'Create', description: 'Create new records.' },
  { code: 'edit', label: 'Edit', description: 'Update existing records.' },
  { code: 'delete', label: 'Delete', description: 'Delete existing records.' },
  { code: 'import', label: 'Import', description: 'Import bulk data.' },
  { code: 'export', label: 'Export', description: 'Export plugin data.' },
  { code: 'manage_settings', label: 'Manage Settings', description: 'Edit plugin configuration.' },
  { code: 'manage_users', label: 'Manage Users', description: 'Manage plugin user assignments.' },
  { code: 'admin', label: 'Administrative Actions', description: 'Perform administrative operations.' },
] as const;

export const DEFAULT_PLUGIN_ROLES = ['tenant_admin', 'editor', 'viewer'] as const;

const PERM_CACHE_TTL_MS = 10_000;
const permCache = new BoundedTtlMap<string, boolean>(2000, PERM_CACHE_TTL_MS);

function cacheKey(tenantId: string, pluginId: string, roleName: string, code: string): string {
  return `${tenantId}|${pluginId}|${roleName}|${code}`;
}

export function invalidatePluginPermissionsCache(pluginId?: string, tenantId?: string): void {
  if (!pluginId && !tenantId) {
    permCache.clear();
    return;
  }
  permCache.deleteMatching((k) => {
    const [t, p] = k.split('|');
    if (pluginId && p !== pluginId) return false;
    if (tenantId && t !== tenantId) return false;
    return true;
  });
}

export function buildPermissionCatalog(customPermissions: string[] = []): Array<{ code: string; label: string; description: string; isCustom: boolean }> {
  const base: Array<{ code: string; label: string; description: string; isCustom: boolean }> =
    STANDARD_PLUGIN_PERMISSIONS.map((p) => ({
      code: p.code,
      label: p.label,
      description: p.description,
      isCustom: false,
    }));
  const seen = new Set(base.map((p) => p.code));
  for (const raw of customPermissions) {
    const clean = raw.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    base.push({
      code: clean,
      label: clean,
      description: 'Plugin-defined custom capability.',
      isCustom: true,
    });
  }
  return base;
}

export async function getRolePluginPermissionsMap(
  db: DatabaseAdapter,
  tenantId: string,
  pluginId: string,
  roleName: string
): Promise<Record<string, boolean>> {
  const hasTable = await db.tableExists('plugin_permissions').catch(() => false);
  if (!hasTable) return {};
  const res = await db.query<{ permission_code: string; allowed: number }>(
    `SELECT permission_code, allowed FROM ${db.table('plugin_permissions')}
      WHERE tenant_id = ? AND plugin_id = ? AND role_name = ?`,
    [tenantId, pluginId, roleName]
  );
  const map: Record<string, boolean> = {};
  for (const row of res.rows) {
    map[row.permission_code] = Number(row.allowed) === 1;
  }
  return map;
}

export async function setRolePluginPermissions(
  db: DatabaseAdapter,
  params: {
    tenantId: string;
    pluginId: string;
    roleName: string;
    allowedCodes: string[];
    allCodes: string[];
    actorEmail: string;
  }
): Promise<void> {
  if (params.roleName === 'super_admin') {
    throw new Error('Super Admin always retains full plugin governance permissions.');
  }
  const now = new Date().toISOString();
  const allowedSet = new Set(params.allowedCodes.map((c) => c.trim().toLowerCase()).filter(Boolean));
  const uniqueCodes = Array.from(new Set([...params.allCodes, ...allowedSet]));

  for (const code of uniqueCodes) {
    const allowed = allowedSet.has(code) ? 1 : 0;
    const exists = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('plugin_permissions')}
        WHERE tenant_id = ? AND plugin_id = ? AND role_name = ? AND permission_code = ? LIMIT 1`,
      [params.tenantId, params.pluginId, params.roleName, code]
    );
    if (exists.rows.length > 0) {
      await db.query(
        `UPDATE ${db.table('plugin_permissions')}
            SET allowed = ?, updated_by = ?, updated_at = ?
          WHERE tenant_id = ? AND plugin_id = ? AND role_name = ? AND permission_code = ?`,
        [allowed, params.actorEmail, now, params.tenantId, params.pluginId, params.roleName, code]
      );
    } else {
      await db.query(
        `INSERT INTO ${db.table('plugin_permissions')}
          (tenant_id, plugin_id, role_name, permission_code, allowed, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [params.tenantId, params.pluginId, params.roleName, code, allowed, params.actorEmail, now]
      );
    }
  }
  invalidatePluginPermissionsCache(params.pluginId, params.tenantId);
}

export async function resetRolePluginPermissions(
  db: DatabaseAdapter,
  tenantId: string,
  pluginId: string,
  roleName: string
): Promise<void> {
  await db.query(
    `DELETE FROM ${db.table('plugin_permissions')} WHERE tenant_id = ? AND plugin_id = ? AND role_name = ?`,
    [tenantId, pluginId, roleName]
  );
  invalidatePluginPermissionsCache(pluginId, tenantId);
}

/**
 * Server-side, deny-by-default granular plugin permission check.
 * - super_admin is always permitted.
 * - Non-super-admin requires the plugin to be enabled for tenantId AND an explicit allowed=1 row
 *   in plugin_permissions for (tenantId, pluginId, roleName, permissionCode).
 * - Immediately invalidated whenever permissions are updated or reset.
 *
 * TRUST MODEL NOTE: Enforcing SDK permissions against in-process JavaScript protects
 * authorized route/API entry points, but is NOT an OS-level sandbox against malicious
 * trusted plugin code.
 */
export async function hasPluginPermission(
  db: DatabaseAdapter,
  params: {
    role: string;
    tenantId: string;
    pluginId: string;
    permissionCode: string;
  }
): Promise<boolean> {
  if (params.role === 'super_admin') return true;
  if (!params.tenantId || !params.pluginId || !params.permissionCode) return false;

  const tenantEnabled = await isPluginEnabledForTenant(db, params.tenantId, params.pluginId);
  if (!tenantEnabled) return false;

  const code = params.permissionCode.trim().toLowerCase();
  const ck = cacheKey(params.tenantId, params.pluginId, params.role, code);
  const hit = permCache.get(ck);
  if (hit !== undefined) return hit;

  const hasTable = await db.tableExists('plugin_permissions').catch(() => false);
  if (!hasTable) {
    permCache.set(ck, false, PERM_CACHE_TTL_MS);
    return false;
  }
  const res = await db.query<{ allowed: number }>(
    `SELECT allowed FROM ${db.table('plugin_permissions')}
      WHERE tenant_id = ? AND plugin_id = ? AND role_name = ? AND permission_code = ? LIMIT 1`,
    [params.tenantId, params.pluginId, params.role, code]
  );
  const allowed = res.rows.length > 0 && Number(res.rows[0]!.allowed) === 1;
  permCache.set(ck, allowed, PERM_CACHE_TTL_MS);
  return allowed;
}
