import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { getClientIp } from '../middleware/security.js';

const RBAC_CACHE_TTL_MS = 10_000;

interface RolePermCacheEntry {
  expiresAt: number;
  map: Record<string, string[]>;
}

const rolePermCache = new Map<string, RolePermCacheEntry>();

export function invalidateRbacCache(appRoot?: string): void {
  if (appRoot) {
    rolePermCache.delete(appRoot);
  } else {
    rolePermCache.clear();
  }
}

export async function getRolePermissionsMap(ctx: AppContext): Promise<Record<string, string[]>> {
  const cacheKey = ctx.paths.appRoot;
  const hit = rolePermCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.map;
  }

  const db = ctx.dbManager.get();
  const map: Record<string, Set<string>> = {};

  let rolesRows: Array<{ slug: string; permissions_json?: string | null }> = [];
  try {
    const res = await db.query<{ slug: string; permissions_json: string | null }>(
      `SELECT slug, permissions_json FROM ${db.table('roles')}`
    );
    rolesRows = res.rows;
  } catch {
    const res = await db.query<{ slug: string }>(`SELECT slug FROM ${db.table('roles')}`);
    rolesRows = res.rows;
  }

  for (const r of rolesRows) {
    const set = new Set<string>();
    if (r.permissions_json) {
      try {
        const parsed = JSON.parse(r.permissions_json) as unknown;
        if (Array.isArray(parsed)) {
          for (const code of parsed) {
            if (typeof code === 'string' && code.trim()) set.add(code.trim());
          }
        }
      } catch {
        // Ignore malformed legacy JSON
      }
    }
    map[r.slug] = set;
  }

  const rpRes = await db.query<{ role_slug: string; permission_code: string }>(
    `SELECT role_slug, permission_code FROM ${db.table('role_permissions')}`
  );
  for (const row of rpRes.rows) {
    if (!map[row.role_slug]) {
      map[row.role_slug] = new Set<string>();
    }
    map[row.role_slug]!.add(row.permission_code);
  }

  const out: Record<string, string[]> = {};
  for (const [slug, set] of Object.entries(map)) {
    out[slug] = Array.from(set).sort();
  }

  rolePermCache.set(cacheKey, {
    expiresAt: Date.now() + RBAC_CACHE_TTL_MS,
    map: out,
  });

  return out;
}

export async function getEffectiveRoleForTenant(
  ctx: AppContext,
  adminId: number,
  baseRole: string,
  tenantId?: string
): Promise<string> {
  if (baseRole === 'super_admin') return 'super_admin';
  if (!tenantId) return baseRole;
  const db = ctx.dbManager.get();
  const mem = await db.query<{ role_slug: string }>(
    `SELECT role_slug
       FROM ${db.table('tenant_memberships')}
      WHERE tenant_id = ? AND admin_id = ? AND status = 'active'
      LIMIT 1`,
    [tenantId, adminId]
  );
  return mem.rows[0]?.role_slug || baseRole;
}

export async function hasPermission(
  ctx: AppContext,
  adminId: number,
  baseRole: string,
  permissionCode: string,
  tenantId?: string
): Promise<boolean> {
  const effectiveRole = await getEffectiveRoleForTenant(ctx, adminId, baseRole, tenantId);
  const map = await getRolePermissionsMap(ctx);
  const perms = map[effectiveRole] || [];
  if (perms.includes('platform:super:all') || effectiveRole === 'super_admin') {
    return true;
  }
  return perms.includes(permissionCode);
}

export async function requirePermission(
  req: FastifyRequest,
  reply: FastifyReply,
  ctx: AppContext,
  permissionCode: string,
  tenantId?: string
): Promise<boolean> {
  const session = req.cmsSession;
  if (!session) {
    const acceptsJson = String(req.headers.accept || '').includes('application/json');
    if (acceptsJson) {
      void reply.code(401).send({ error: 'Authentication required.' });
    } else {
      void reply.redirect('/login');
    }
    return false;
  }

  const allowed = await hasPermission(
    ctx,
    session.adminId,
    session.role,
    permissionCode,
    tenantId || session.activeTenantId || undefined
  );
  if (!allowed) {
    await ctx.audit.log({
      eventType: 'rbac.access_denied',
      tenantId: tenantId || session.activeTenantId || undefined,
      actorEmail: session.email,
      ipAddress: getClientIp(req),
      summary: `Denied permission "${permissionCode}" for role "${session.role}"`,
    });
    const acceptsJson = String(req.headers.accept || '').includes('application/json');
    if (acceptsJson) {
      void reply.code(403).send({ error: `Forbidden: missing required permission "${permissionCode}".` });
      return false;
    }
    void reply.code(403).view('errors/error.njk', {
      title: 'Access Denied · BasketHunt Enterprise CMS',
      statusCode: 403,
      message: `Your role lacks the required permission (${permissionCode}) for this operation.`,
    });
    return false;
  }
  return true;
}

export async function createCustomRole(
  ctx: AppContext,
  input: {
    slug?: string;
    name: string;
    scope?: string;
    description?: string;
    permissions: string[];
    actorRole: string;
    actorEmail: string;
    ipAddress?: string;
  }
): Promise<{ ok: true; slug: string } | { ok: false; error: string }> {
  const name = String(input.name || '').trim();
  if (name.length < 2 || name.length > 80) {
    return { ok: false, error: 'Role name must be between 2 and 80 characters.' };
  }

  const rawSlug = String(input.slug || name)
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 44);
  if (!rawSlug || !/^[a-z][a-z0-9_]{1,43}$/.test(rawSlug)) {
    return { ok: false, error: 'Role slug must begin with a letter and contain lowercase letters, numbers, or underscores.' };
  }

  const scope = input.scope === 'global' ? 'global' : 'tenant';
  if (input.actorRole !== 'super_admin' && scope !== 'tenant') {
    return { ok: false, error: 'Tenant administrators may only create tenant-scoped roles.' };
  }

  const db = ctx.dbManager.get();
  const exists = await db.query<{ slug: string }>(
    `SELECT slug FROM ${db.table('roles')} WHERE slug = ? LIMIT 1`,
    [rawSlug]
  );
  if (exists.rows.length > 0) {
    return { ok: false, error: `Role slug "${rawSlug}" already exists.` };
  }

  const validPermsRes = await db.query<{ code: string; scope: string }>(
    `SELECT code, scope FROM ${db.table('permissions')}`
  );
  const validPermMap = new Map(validPermsRes.rows.map((p) => [p.code, p.scope]));

  const cleanPerms: string[] = [];
  for (const code of Array.from(new Set(input.permissions.map((c) => c.trim()).filter(Boolean)))) {
    const pScope = validPermMap.get(code);
    if (!pScope) {
      return { ok: false, error: `Unknown permission code "${code}".` };
    }
    if ((input.actorRole !== 'super_admin' || scope === 'tenant') && (code.startsWith('platform:') || pScope === 'global')) {
      return { ok: false, error: `Platform/global permission "${code}" cannot be granted to a tenant role or by a tenant admin.` };
    }
    cleanPerms.push(code);
  }

  const now = new Date().toISOString();
  try {
    await db.query(
      `INSERT INTO ${db.table('roles')} (slug, name, scope, description, is_system, permissions_json, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
      [rawSlug, name, scope, String(input.description || '').slice(0, 240) || null, JSON.stringify(cleanPerms), now]
    );
  } catch {
    await db.query(
      `INSERT INTO ${db.table('roles')} (slug, name, scope, description, is_system, created_at)
       VALUES (?, ?, ?, ?, 0, ?)`,
      [rawSlug, name, scope, String(input.description || '').slice(0, 240) || null, now]
    );
  }

  for (const code of cleanPerms) {
    await db.query(
      `INSERT INTO ${db.table('role_permissions')} (role_slug, permission_code) VALUES (?, ?)`,
      [rawSlug, code]
    );
  }

  invalidateRbacCache(ctx.paths.appRoot);
  await ctx.audit.log({
    eventType: 'rbac.role_created',
    actorEmail: input.actorEmail,
    ipAddress: input.ipAddress,
    summary: `Created custom ${scope} role "${name}" (${rawSlug}) with ${cleanPerms.length} permission(s)`,
  });
  return { ok: true, slug: rawSlug };
}

export async function updateRolePermissions(
  ctx: AppContext,
  slug: string,
  permCodes: string[],
  actorRole: string,
  actorEmail: string,
  ipAddress?: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = ctx.dbManager.get();
  const roleRes = await db.query<{ slug: string; scope: string; is_system: number }>(
    `SELECT slug, scope, is_system FROM ${db.table('roles')} WHERE slug = ? LIMIT 1`,
    [slug]
  );
  const role = roleRes.rows[0];
  if (!role) return { ok: false, error: 'Role not found.' };

  if (role.slug === 'super_admin') {
    if (!permCodes.includes('platform:super:all')) {
      return { ok: false, error: 'Super Administrator role must retain platform:super:all.' };
    }
  }
  if (actorRole !== 'super_admin' && (role.is_system === 1 || role.scope === 'global')) {
    return { ok: false, error: 'Tenant administrators cannot modify system or global roles.' };
  }

  const validPermsRes = await db.query<{ code: string; scope: string }>(
    `SELECT code, scope FROM ${db.table('permissions')}`
  );
  const validPermMap = new Map(validPermsRes.rows.map((p) => [p.code, p.scope]));

  const cleanPerms: string[] = [];
  for (const code of Array.from(new Set(permCodes.map((c) => c.trim()).filter(Boolean)))) {
    const pScope = validPermMap.get(code);
    if (!pScope) {
      return { ok: false, error: `Unknown permission code "${code}".` };
    }
    if ((actorRole !== 'super_admin' || role.scope === 'tenant') && (code.startsWith('platform:') || pScope === 'global')) {
      return { ok: false, error: `Global/platform permission "${code}" cannot be assigned to a tenant-scoped role.` };
    }
    cleanPerms.push(code);
  }

  await db.query(`DELETE FROM ${db.table('role_permissions')} WHERE role_slug = ?`, [slug]);
  for (const code of cleanPerms) {
    await db.query(
      `INSERT INTO ${db.table('role_permissions')} (role_slug, permission_code) VALUES (?, ?)`,
      [slug, code]
    );
  }
  try {
    await db.query(`UPDATE ${db.table('roles')} SET permissions_json = ? WHERE slug = ?`, [JSON.stringify(cleanPerms), slug]);
  } catch {
    // Migration 0005 optional
  }

  invalidateRbacCache(ctx.paths.appRoot);
  await ctx.audit.log({
    eventType: 'rbac.role_updated',
    actorEmail,
    ipAddress,
    summary: `Updated permissions for role "${slug}" (${cleanPerms.length} permission(s))`,
  });
  return { ok: true };
}

export async function deleteCustomRole(
  ctx: AppContext,
  slug: string,
  actorRole: string,
  actorEmail: string,
  ipAddress?: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = ctx.dbManager.get();
  const roleRes = await db.query<{ slug: string; scope: string; is_system: number }>(
    `SELECT slug, scope, is_system FROM ${db.table('roles')} WHERE slug = ? LIMIT 1`,
    [slug]
  );
  const role = roleRes.rows[0];
  if (!role) return { ok: false, error: 'Role not found.' };
  if (role.is_system === 1) return { ok: false, error: 'System baseline roles cannot be deleted.' };
  if (actorRole !== 'super_admin' && role.scope !== 'tenant') {
    return { ok: false, error: 'Only Super Admin may delete global roles.' };
  }

  await db.query(`UPDATE ${db.table('tenant_memberships')} SET role_slug = 'viewer' WHERE role_slug = ?`, [slug]);
  await db.query(`UPDATE ${db.table('administrators')} SET role = 'viewer' WHERE role = ?`, [slug]);
  await db.query(`DELETE FROM ${db.table('role_permissions')} WHERE role_slug = ?`, [slug]);
  await db.query(`DELETE FROM ${db.table('roles')} WHERE slug = ?`, [slug]);

  invalidateRbacCache(ctx.paths.appRoot);
  await ctx.audit.log({
    eventType: 'rbac.role_deleted',
    actorEmail,
    ipAddress,
    summary: `Deleted custom role "${slug}" (assigned accounts moved to viewer)`,
  });
  return { ok: true };
}

export async function assignUserRoleAndTenant(
  ctx: AppContext,
  input: {
    userId: number;
    roleSlug: string;
    tenantId?: string;
    actorRole: string;
    actorEmail: string;
    ipAddress?: string;
  }
): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = ctx.dbManager.get();
  const userRes = await db.query<{ id: number; email: string; role: string; status: string }>(
    `SELECT id, email, role, status FROM ${db.table('administrators')} WHERE id = ? LIMIT 1`,
    [input.userId]
  );
  const targetUser = userRes.rows[0];
  if (!targetUser) return { ok: false, error: 'User account not found.' };

  const roleRes = await db.query<{ slug: string; scope: string }>(
    `SELECT slug, scope FROM ${db.table('roles')} WHERE slug = ? LIMIT 1`,
    [input.roleSlug]
  );
  const targetRole = roleRes.rows[0];
  if (!targetRole) return { ok: false, error: `Role "${input.roleSlug}" does not exist.` };

  if (input.actorRole !== 'super_admin') {
    if (targetUser.role === 'super_admin') {
      return { ok: false, error: 'Tenant administrators cannot modify a Super Administrator account.' };
    }
    if (targetRole.slug === 'super_admin' || targetRole.scope === 'global') {
      return { ok: false, error: 'Tenant administrators cannot assign Super Admin or global roles.' };
    }
  }

  if (targetUser.role === 'super_admin' && targetRole.slug !== 'super_admin') {
    const supRes = await db.query<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM ${db.table('administrators')} WHERE role = 'super_admin' AND status = 'active'`
    );
    if (Number(supRes.rows[0]?.cnt || 0) <= 1) {
      return { ok: false, error: 'Cannot demote the last active Super Administrator.' };
    }
  }

  const now = new Date().toISOString();
  await db.query(
    `UPDATE ${db.table('administrators')} SET role = ?, updated_at = ? WHERE id = ?`,
    [targetRole.slug, now, targetUser.id]
  );

  if (input.tenantId) {
    const tenantExists = await db.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM ${db.table('tenants')} WHERE tenant_id = ? AND status <> 'retired' LIMIT 1`,
      [input.tenantId]
    );
    if (tenantExists.rows.length > 0) {
      const memExists = await db.query<{ id: number }>(
        `SELECT id FROM ${db.table('tenant_memberships')} WHERE tenant_id = ? AND admin_id = ? LIMIT 1`,
        [input.tenantId, targetUser.id]
      );
      if (memExists.rows[0]) {
        await db.query(
          `UPDATE ${db.table('tenant_memberships')} SET role_slug = ?, status = 'active' WHERE id = ?`,
          [targetRole.slug, memExists.rows[0].id]
        );
      } else {
        await db.query(
          `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
           VALUES (?, ?, ?, 'active', ?)`,
          [input.tenantId, targetUser.id, targetRole.slug, now]
        );
      }
    }
  }

  invalidateRbacCache(ctx.paths.appRoot);
  await ctx.audit.log({
    eventType: 'rbac.user_assigned',
    tenantId: input.tenantId,
    actorEmail: input.actorEmail,
    ipAddress: input.ipAddress,
    summary: `Assigned role "${targetRole.slug}" to ${targetUser.email}${input.tenantId ? ` in tenant ${input.tenantId}` : ''}`,
  });
  return { ok: true };
}
