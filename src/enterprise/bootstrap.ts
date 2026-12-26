import crypto from 'node:crypto';
import type { DatabaseAdapter } from '../database/types.js';
import { DETACHABLE_MODULE_SPECS } from './module-contracts.js';

export const PRIMARY_TENANT_ID = 'tn_primary_001';
export const DEFAULT_APP_ID = 'app_central_cms';
export const DEFAULT_APP_SLUG = 'central-cms';

export interface PrimaryOrgSeedInput {
  tenantId?: string;
  name: string;
  slug: string;
  contactEmail: string;
  country?: string;
  timezone?: string;
  logoRef?: string;
  contactPhone?: string;
  websiteUrl?: string;
  description?: string;
  address?: string;
  defaultLanguage?: string;
  defaultCurrency?: string;
  operatingMode?: 'single_tenant' | 'multi_tenant';
  ownerAdminId?: number;
}

/**
 * Resolves the active primary tenant identifier from the database (`is_primary = 1`),
 * falling back to `PRIMARY_TENANT_ID` for legacy compatibility.
 */
export async function getPrimaryTenantId(db: DatabaseAdapter): Promise<string> {
  try {
    const res = await db.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM ${db.table('tenants')} WHERE is_primary = 1 ORDER BY id ASC LIMIT 1`
    );
    if (res.rows[0]?.tenant_id) {
      return res.rows[0].tenant_id;
    }
  } catch {
    // Fallback below
  }
  return PRIMARY_TENANT_ID;
}

const DEFAULT_ROLES: Array<{ slug: string; name: string; scope: string; description: string }> = [
  { slug: 'super_admin', name: 'Super Administrator', scope: 'global', description: 'Full platform governance, Central provider configuration, plugin & theme approvals.' },
  { slug: 'tenant_admin', name: 'Tenant Administrator', scope: 'tenant', description: 'Manages assigned tenant applications, users, permitted branding, and IP rules.' },
  { slug: 'app_admin', name: 'Application Admin', scope: 'tenant', description: 'Operates assigned applications within tenant boundaries and entitlements.' },
  { slug: 'operator', name: 'Platform Operator', scope: 'global', description: 'Monitors queues, logs, backups, and health without altering Central secrets.' },
  { slug: 'viewer', name: 'Auditor / Viewer', scope: 'tenant', description: 'Read-only access to dashboards, audit records, and analytics.' },
];

const DEFAULT_PERMISSIONS: Array<{ code: string; label: string; resource: string; scope: string }> = [
  { code: 'platform:super:all', label: 'Full Super Admin Governance', resource: 'platform', scope: 'global' },
  { code: 'platform:central:configure', label: 'Configure Central Providers', resource: 'modules', scope: 'global' },
  { code: 'platform:mode:transition', label: 'Transition Operating Mode', resource: 'mode', scope: 'global' },
  { code: 'platform:plugin:manage', label: 'Approve & Install Plugins', resource: 'plugins', scope: 'global' },
  { code: 'platform:theme:manage', label: 'Manage Central Theme Library', resource: 'themes', scope: 'global' },
  { code: 'platform:secrets:manage', label: 'Manage Secrets Vault', resource: 'secrets', scope: 'global' },
  { code: 'platform:update:execute', label: 'Execute CMS Updates & Rollback', resource: 'updates', scope: 'global' },
  { code: 'platform:migration:execute', label: 'Create & Restore Migration Archives', resource: 'migrations', scope: 'global' },
  { code: 'tenant:app:read', label: 'View Assigned Applications', resource: 'applications', scope: 'tenant' },
  { code: 'tenant:users:manage', label: 'Manage Tenant Users & Roles', resource: 'users', scope: 'tenant' },
  { code: 'tenant:branding:edit', label: 'Edit Permitted Colors & Logo', resource: 'branding', scope: 'tenant' },
  { code: 'tenant:ip:manage', label: 'Manage Tenant/App IP Policies', resource: 'ip_security', scope: 'tenant' },
  { code: 'tenant:usage:read', label: 'View Usage & Entitlements', resource: 'quota', scope: 'tenant' },
  { code: 'tenant:audit:read', label: 'View Tenant Audit History', resource: 'audit', scope: 'tenant' },
  { code: 'tenant:settings:edit', label: 'Edit Exposed App Settings', resource: 'settings', scope: 'tenant' },
];

const DEFAULT_COMM_CHANNELS: Array<{ key: string; name: string }> = [
  { key: 'email', name: 'Email' },
  { key: 'sms', name: 'SMS' },
  { key: 'whatsapp', name: 'WhatsApp' },
  { key: 'voice', name: 'Voice Calls' },
];

const DEFAULT_QUOTAS: Array<{ key: string; unit: string }> = [
  { key: 'storage_bytes', unit: 'bytes' },
  { key: 'bandwidth_bytes', unit: 'bytes' },
  { key: 'api_requests', unit: 'requests' },
  { key: 'search_queries', unit: 'queries' },
  { key: 'media_jobs', unit: 'jobs' },
];

const DEFAULT_API_OPS = [
  {
    operationId: 'cms.health.read',
    pluginId: 'baskethunt-core',
    method: 'GET',
    path: '/api/v1/health',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'Read platform readiness, version, and operating mode.',
  },
  {
    operationId: 'cms.tenant.read',
    pluginId: 'baskethunt-core',
    method: 'GET',
    path: '/api/v1/tenant',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'Retrieve scoped active organization metadata.',
  },
  {
    operationId: 'cms.applications.list',
    pluginId: 'baskethunt-core',
    method: 'GET',
    path: '/api/v1/applications',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'List applications assigned to the caller tenant.',
  },
  {
    operationId: 'cms.search.query',
    pluginId: 'baskethunt-core',
    method: 'GET',
    path: '/api/v1/search',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'Execute tenant-filtered Universal Search query.',
  },
  {
    operationId: 'cms.analytics.ingest',
    pluginId: 'baskethunt-core',
    method: 'POST',
    path: '/api/v1/analytics/events',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'Emit a standard Universal Analytics event.',
  },
  {
    operationId: 'cms.files.list',
    pluginId: 'baskethunt-core',
    method: 'GET',
    path: '/api/v1/files',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'List tenant-isolated storage object metadata.',
  },
  {
    operationId: 'cms.media.list',
    pluginId: 'baskethunt-core',
    method: 'GET',
    path: '/api/v1/media',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'List WordPress-style central Media Library items for the caller tenant.',
  },
  {
    operationId: 'cms.media.upload',
    pluginId: 'baskethunt-core',
    method: 'POST',
    path: '/api/v1/media/upload',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'Upload media through Central Media Management into active Cloud/Local storage.',
  },
  {
    operationId: 'cms.media.read',
    pluginId: 'baskethunt-core',
    method: 'GET',
    path: '/api/v1/media/:fileId',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'Fetch media item metadata or binary stream via protected CMS route.',
  },
  {
    operationId: 'cms.media.update',
    pluginId: 'baskethunt-core',
    method: 'PATCH',
    path: '/api/v1/media/:fileId',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'Update media title, alt text, caption, and visibility.',
  },
  {
    operationId: 'cms.media.delete',
    pluginId: 'baskethunt-core',
    method: 'DELETE',
    path: '/api/v1/media/:fileId',
    permissionCode: 'tenant:app:read',
    enabled: 1,
    description: 'Delete media asset from Cloud/Local storage and Media Library.',
  },
  {
    operationId: 'cms.internal.raw_backup',
    pluginId: 'baskethunt-core',
    method: 'GET',
    path: '/api/v1/internal/backups',
    permissionCode: 'platform:super:all',
    enabled: 0,
    description: 'Explicitly disabled by default — internal administrative operation.',
  },
];

async function upsertSettingIfMissing(db: DatabaseAdapter, key: string, value: string, group: string, now: string): Promise<void> {
  const res = await db.query<{ setting_key: string }>(
    `SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`,
    [key]
  );
  if (res.rows.length === 0) {
    await db.query(
      `INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`,
      [key, value, group, now]
    );
  }
}

/**
 * Idempotently seeds all BasketHunt Enterprise CMS baseline records after
 * migration 0002 runs. Safe to call on every server boot and preserves all existing accounts.
 */
export async function seedEnterpriseBaseline(
  db: DatabaseAdapter,
  siteName?: string,
  primaryOrg?: PrimaryOrgSeedInput
): Promise<void> {
  const now = new Date().toISOString();

  // Operating mode defaults to single_tenant unless configured during installation
  await upsertSettingIfMissing(db, 'operating_mode', primaryOrg?.operatingMode || 'single_tenant', 'enterprise', now);
  await upsertSettingIfMissing(db, 'trusted_proxy_hops', '1', 'security', now);
  await upsertSettingIfMissing(db, 'ip_fail_closed', 'true', 'security', now);
  await upsertSettingIfMissing(db, 'rto_target_minutes', '30', 'disaster_recovery', now);
  await upsertSettingIfMissing(db, 'rpo_target_minutes', '60', 'disaster_recovery', now);

  // Primary organization / tenant: NEVER recreate or overwrite an existing primary tenant
  const tenantExists = await db.query<{ tenant_id: string }>(
    `SELECT tenant_id FROM ${db.table('tenants')} WHERE is_primary = 1 OR tenant_id = ? ORDER BY is_primary DESC, id ASC LIMIT 1`,
    [PRIMARY_TENANT_ID]
  );

  let effectivePrimaryTenantId = tenantExists.rows[0]?.tenant_id;
  if (!effectivePrimaryTenantId) {
    effectivePrimaryTenantId = primaryOrg?.tenantId || PRIMARY_TENANT_ID;
    const orgName =
      primaryOrg?.name ||
      (siteName && siteName !== 'BasketHunt Enterprise CMS' ? siteName : 'Primary Organization');
    const orgSlug = primaryOrg?.slug || 'primary-organization';
    const orgEmail = primaryOrg?.contactEmail || null;

    await db.query(
      `INSERT INTO ${db.table('tenants')}
        (tenant_id, name, slug, status, is_primary, contact_email, country, timezone, logo_ref, contact_phone, website_url, description, address, default_language, default_currency, owner_admin_id, notes, created_at, updated_at)
       VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        effectivePrimaryTenantId,
        orgName,
        orgSlug,
        orgEmail,
        primaryOrg?.country || null,
        primaryOrg?.timezone || null,
        primaryOrg?.logoRef || null,
        primaryOrg?.contactPhone || null,
        primaryOrg?.websiteUrl || null,
        primaryOrg?.description || null,
        primaryOrg?.address || null,
        primaryOrg?.defaultLanguage || null,
        primaryOrg?.defaultCurrency || null,
        primaryOrg?.ownerAdminId ?? null,
        primaryOrg?.description || 'Primary installation organization.',
        now,
        now,
      ]
    );
  }

  // Default application
  const appExists = await db.query<{ app_id: string }>(
    `SELECT app_id FROM ${db.table('applications')} WHERE app_id = ? LIMIT 1`,
    [DEFAULT_APP_ID]
  );
  if (appExists.rows.length === 0) {
    await db.query(
      `INSERT INTO ${db.table('applications')} (app_id, slug, name, description, launch_url, theme_slug, status, ip_fail_closed, created_at, updated_at)
       VALUES (?, ?, 'Central CMS', 'Core BasketHunt Enterprise CMS application workspace.', '/tenant', 'baskethunt-enterprise', 'active', 1, ?, ?)`,
      [DEFAULT_APP_ID, DEFAULT_APP_SLUG, now, now]
    );
  }

  // Link primary tenant <-> default application
  const taExists = await db.query<{ id: number }>(
    `SELECT id FROM ${db.table('tenant_applications')} WHERE tenant_id = ? AND app_id = ? LIMIT 1`,
    [effectivePrimaryTenantId, DEFAULT_APP_ID]
  );
  if (taExists.rows.length === 0) {
    await db.query(
      `INSERT INTO ${db.table('tenant_applications')} (tenant_id, app_id, status, assigned_at) VALUES (?, ?, 'active', ?)`,
      [effectivePrimaryTenantId, DEFAULT_APP_ID, now]
    );
  }

  // Assign ONLY the initial installation owner (or first super_admin if no memberships exist yet)
  if (primaryOrg?.ownerAdminId) {
    const mExists = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('tenant_memberships')} WHERE tenant_id = ? AND admin_id = ? LIMIT 1`,
      [effectivePrimaryTenantId, primaryOrg.ownerAdminId]
    );
    if (mExists.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
         VALUES (?, ?, 'super_admin', 'active', ?)`,
        [effectivePrimaryTenantId, primaryOrg.ownerAdminId, now]
      );
    }
  } else {
    const anyMembership = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('tenant_memberships')} WHERE tenant_id = ? LIMIT 1`,
      [effectivePrimaryTenantId]
    );
    if (anyMembership.rows.length === 0) {
      const ownerRes = await db.query<{ id: number; role: string }>(
        `SELECT id, role FROM ${db.table('administrators')} WHERE role = 'super_admin' ORDER BY id ASC LIMIT 1`
      );
      const owner = ownerRes.rows[0];
      if (owner) {
        await db.query(
          `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
           VALUES (?, ?, 'super_admin', 'active', ?)`,
          [effectivePrimaryTenantId, owner.id, now]
        );
      }
    }
  }

  // Roles & Permissions
  for (const r of DEFAULT_ROLES) {
    const ex = await db.query<{ slug: string }>(`SELECT slug FROM ${db.table('roles')} WHERE slug = ? LIMIT 1`, [r.slug]);
    if (ex.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('roles')} (slug, name, scope, description, is_system, created_at) VALUES (?, ?, ?, ?, 1, ?)`,
        [r.slug, r.name, r.scope, r.description, now]
      );
    }
  }
  for (const p of DEFAULT_PERMISSIONS) {
    const ex = await db.query<{ code: string }>(`SELECT code FROM ${db.table('permissions')} WHERE code = ? LIMIT 1`, [p.code]);
    if (ex.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('permissions')} (code, label, resource, scope) VALUES (?, ?, ?, ?)`,
        [p.code, p.label, p.resource, p.scope]
      );
    }
  }
  const grantMap: Record<string, string[]> = {
    super_admin: DEFAULT_PERMISSIONS.map((p) => p.code),
    tenant_admin: DEFAULT_PERMISSIONS.filter((p) => p.scope === 'tenant').map((p) => p.code),
    app_admin: ['tenant:app:read', 'tenant:branding:edit', 'tenant:usage:read', 'tenant:settings:edit'],
    operator: ['tenant:app:read', 'tenant:audit:read', 'tenant:usage:read'],
    viewer: ['tenant:app:read', 'tenant:audit:read', 'tenant:usage:read'],
  };
  for (const [roleSlug, codes] of Object.entries(grantMap)) {
    for (const code of codes) {
      const ex = await db.query<{ role_slug: string }>(
        `SELECT role_slug FROM ${db.table('role_permissions')} WHERE role_slug = ? AND permission_code = ? LIMIT 1`,
        [roleSlug, code]
      );
      if (ex.rows.length === 0) {
        await db.query(
          `INSERT INTO ${db.table('role_permissions')} (role_slug, permission_code) VALUES (?, ?)`,
          [roleSlug, code]
        );
      }
    }
    try {
      const roleRow = await db.query<{ permissions_json: string | null }>(
        `SELECT permissions_json FROM ${db.table('roles')} WHERE slug = ? LIMIT 1`,
        [roleSlug]
      );
      if (roleRow.rows[0] && !roleRow.rows[0].permissions_json) {
        await db.query(
          `UPDATE ${db.table('roles')} SET permissions_json = ? WHERE slug = ?`,
          [JSON.stringify(codes), roleSlug]
        );
      }
    } catch {
      // Migration 0005 may not yet exist in older unit-test fixtures
    }
  }

  // Exact 9 Detachable Modules (all start Local Active, Removal Locked)
  for (const mod of DETACHABLE_MODULE_SPECS) {
    const ex = await db.query<{ module_key: string }>(
      `SELECT module_key FROM ${db.table('detachable_modules')} WHERE module_key = ? LIMIT 1`,
      [mod.moduleKey]
    );
    if (ex.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('detachable_modules')}
          (module_key, module_number, name, description, contract_version, active_provider, local_status, central_provider, central_status, health_status, last_test_at, last_test_result, removal_unlocked, blockers_json, updated_at)
         VALUES (?, ?, ?, ?, ?, 'local', 'local_active', ?, 'not_configured', 'local_active', ?, 'Local service contract active', 0, ?, ?)`,
        [
          mod.moduleKey,
          mod.moduleNumber,
          mod.name,
          mod.description,
          mod.contractVersion,
          mod.defaultCentralCandidate,
          now,
          JSON.stringify(mod.removalPrerequisites),
          now,
        ]
      );
    }
  }

  // 4 independent Communication channels
  for (const ch of DEFAULT_COMM_CHANNELS) {
    const ex = await db.query<{ channel_key: string }>(
      `SELECT channel_key FROM ${db.table('comm_channels')} WHERE channel_key = ? LIMIT 1`,
      [ch.key]
    );
    if (ex.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('comm_channels')} (channel_key, name, active_provider, status, updated_at)
         VALUES (?, ?, 'local', 'local_active', ?)`,
        [ch.key, ch.name, now]
      );
    }
  }

  // Default unlimited local quotas for primary tenant (PDF Section 11.2)
  for (const q of DEFAULT_QUOTAS) {
    const ex = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('quota_policies')} WHERE tenant_id = ? AND resource_key = ? LIMIT 1`,
      [effectivePrimaryTenantId, q.key]
    );
    if (ex.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('quota_policies')} (tenant_id, resource_key, policy_mode, limit_value, exhaustion_action, unit, updated_at)
         VALUES (?, ?, 'unlimited', NULL, 'block', ?, ?)`,
        [effectivePrimaryTenantId, q.key, q.unit, now]
      );
    }
  }

  // Default entitlements
  for (const feature of ['reporting', 'universal_search', 'media_library', 'public_seo_gateway', 'webhooks']) {
    const ex = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('entitlements')} WHERE tenant_id = ? AND feature_key = ? LIMIT 1`,
      [effectivePrimaryTenantId, feature]
    );
    if (ex.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('entitlements')} (tenant_id, feature_key, enabled, source, updated_at)
         VALUES (?, ?, 1, 'local', ?)`,
        [effectivePrimaryTenantId, feature, now]
      );
    }
  }

  // Default Theme Center entry
  const themeExists = await db.query<{ slug: string }>(
    `SELECT slug FROM ${db.table('themes')} WHERE slug = 'baskethunt-enterprise' LIMIT 1`
  );
  if (themeExists.rows.length === 0) {
    await db.query(
      `INSERT INTO ${db.table('themes')} (slug, name, version, status, is_default, allowed_tokens_json, description, created_at, updated_at)
       VALUES ('baskethunt-enterprise', 'BasketHunt Enterprise', '1.0.0', 'published', 1, ?, 'Official ultra-wide obsidian & orange enterprise theme.', ?, ?)`,
      [JSON.stringify({ primary_color: '#FF6B00', accent_color: '#111318', editableFields: ['primary_color', 'accent_color', 'logo'] }), now, now]
    );
  }

  // Default tenant branding
  const brandingExists = await db.query<{ id: number }>(
    `SELECT id FROM ${db.table('tenant_branding')} WHERE tenant_id = ? AND app_id = ? LIMIT 1`,
    [effectivePrimaryTenantId, DEFAULT_APP_ID]
  );
  if (brandingExists.rows.length === 0) {
    await db.query(
      `INSERT INTO ${db.table('tenant_branding')} (tenant_id, app_id, theme_slug, primary_color, accent_color, logo_file_id, updated_by, updated_at)
       VALUES (?, ?, 'baskethunt-enterprise', '#FF6B00', '#111318', NULL, 'system', ?)`,
      [effectivePrimaryTenantId, DEFAULT_APP_ID, now]
    );
  }

  // Default API Operation Registry
  for (const op of DEFAULT_API_OPS) {
    const ex = await db.query<{ operation_id: string }>(
      `SELECT operation_id FROM ${db.table('api_operations')} WHERE operation_id = ? LIMIT 1`,
      [op.operationId]
    );
    if (ex.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('api_operations')} (operation_id, plugin_id, method, path, permission_code, enabled, rate_limit_rpm, idempotent, description, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 60, 1, ?, ?)`,
        [op.operationId, op.pluginId, op.method, op.path, op.permissionCode, op.enabled, op.description, now]
      );
    }
  }

  // Initial Public Content Gateway announcement (explicitly declared public)
  const pubExists = await db.query<{ content_id: string }>(
    `SELECT content_id FROM ${db.table('public_content_declarations')} WHERE app_slug = ? AND slug = 'welcome' LIMIT 1`,
    [DEFAULT_APP_SLUG]
  );
  if (pubExists.rows.length === 0) {
    await db.query(
      `INSERT INTO ${db.table('public_content_declarations')} (content_id, tenant_id, app_slug, plugin_id, slug, title, meta_description, body_text, visibility, indexable, canonical_url, updated_at)
       VALUES (?, ?, ?, 'baskethunt-core', 'welcome', 'Welcome to BasketHunt Enterprise CMS', 'Governed public content gateway served by BasketHunt Enterprise CMS.', 'This page is served through the governed Public Content & SEO Gateway. Private administration routes, tenant records, and undeclared plugin data are strictly excluded.', 'public', 1, '/public/central-cms/welcome', ?)`,
      [`pub_${crypto.randomBytes(6).toString('hex')}`, effectivePrimaryTenantId, DEFAULT_APP_SLUG, now]
    );
  }

  // Seed one initial Universal Search entry for the primary tenant
  const searchExists = await db.query<{ entry_id: string }>(
    `SELECT entry_id FROM ${db.table('search_index_entries')} WHERE tenant_id = ? LIMIT 1`,
    [effectivePrimaryTenantId]
  );
  if (searchExists.rows.length === 0) {
    await db.query(
      `INSERT INTO ${db.table('search_index_entries')} (entry_id, tenant_id, app_id, resource_type, resource_id, title, body_text, visibility, permission_required, updated_at)
       VALUES (?, ?, ?, 'page', 'welcome', 'Welcome to BasketHunt Enterprise CMS', 'BasketHunt Enterprise CMS local-first modular platform with tenant isolation, Update Center, Migration Center, and nine detachable modules.', 'public', NULL, ?)`,
      [`srch_${crypto.randomBytes(6).toString('hex')}`, effectivePrimaryTenantId, DEFAULT_APP_ID, now]
    );
  }
}
