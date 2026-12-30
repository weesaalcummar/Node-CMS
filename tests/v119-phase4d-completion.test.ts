import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MariaDbAdapter } from '../src/database/mariadb-adapter.js';
import type { DatabaseAdapter, DbConfig } from '../src/database/types.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { createAppPaths } from '../src/core/paths.js';
import { PluginPackageService } from '../src/enterprise/plugin-package-service.js';
import {
  buildPermissionCatalog,
  getRolePluginPermissionsMap,
  hasPluginPermission,
  invalidatePluginPermissionsCache,
  resetRolePluginPermissions,
  setRolePluginPermissions,
} from '../src/enterprise/plugin-permissions.js';

function parseMysqlUrl(rawUrl: string, prefix: string): DbConfig {
  const u = new URL(rawUrl);
  return {
    driver: 'mariadb',
    host: u.hostname,
    port: Number(u.port || 3306),
    database: u.pathname.replace(/^\//, ''),
    user: decodeURIComponent(u.username || 'root'),
    password: decodeURIComponent(u.password || ''),
    prefix,
    tls: u.searchParams.get('tls') === 'true' || u.searchParams.get('ssl') === 'true',
  };
}

async function runPermissionsSuite(db: DatabaseAdapter, workDir: string): Promise<void> {
  const paths = createAppPaths({ appRoot: workDir });
  const mig = new MigrationEngine(db, path.join(workDir, 'locks'));
  await mig.runUp(ALL_CMS_MIGRATIONS);
  const svc = new PluginPackageService(paths, () => db);

  invalidatePluginPermissionsCache();

  // 1. Permission catalog merges standard 9 + custom plugin capabilities
  const catalog = buildPermissionCatalog(['demo:sync', 'view']);
  assert.ok(catalog.length === 10, `Expected 10 catalog entries (9 standard + 1 unique custom), got ${catalog.length}`);
  assert.equal(catalog.find((c) => c.code === 'demo:sync')?.isCustom, true);

  // 2. Super Admin always allowed
  assert.equal(
    await hasPluginPermission(db, {
      role: 'super_admin',
      tenantId: 'tn_a',
      pluginId: 'bh-perm-demo',
      permissionCode: 'delete',
    }),
    true
  );

  // 3. Deny-by-default for non-super-admin
  assert.equal(
    await hasPluginPermission(db, {
      role: 'tenant_admin',
      tenantId: 'tn_a',
      pluginId: 'bh-perm-demo',
      permissionCode: 'view',
    }),
    false
  );

  // 4. Grant view & create for Tenant A, tenant_admin -> immediately enforced (cache invalidated)
  await setRolePluginPermissions(db, {
    tenantId: 'tn_a',
    pluginId: 'bh-perm-demo',
    roleName: 'tenant_admin',
    allowedCodes: ['view', 'create', 'demo:sync'],
    allCodes: catalog.map((c) => c.code),
    actorEmail: 'admin@baskethunt.local',
  });
  assert.equal(
    await hasPluginPermission(db, { role: 'tenant_admin', tenantId: 'tn_a', pluginId: 'bh-perm-demo', permissionCode: 'view' }),
    true
  );
  assert.equal(
    await hasPluginPermission(db, { role: 'tenant_admin', tenantId: 'tn_a', pluginId: 'bh-perm-demo', permissionCode: 'delete' }),
    false
  );

  // 5. Cross-tenant isolation: Tenant B remains denied
  assert.equal(
    await hasPluginPermission(db, { role: 'tenant_admin', tenantId: 'tn_b', pluginId: 'bh-perm-demo', permissionCode: 'view' }),
    false
  );

  // 6. Disabling plugin for Tenant A immediately blocks permitted role
  await svc.assignPluginToTenant({ tenantId: 'tn_a', pluginId: 'bh-perm-demo', enabled: false, actorEmail: 'admin@baskethunt.local' });
  assert.equal(
    await hasPluginPermission(db, { role: 'tenant_admin', tenantId: 'tn_a', pluginId: 'bh-perm-demo', permissionCode: 'view' }),
    false
  );
  await svc.assignPluginToTenant({ tenantId: 'tn_a', pluginId: 'bh-perm-demo', enabled: true, actorEmail: 'admin@baskethunt.local' });

  // 7. Resetting permissions restores deny-by-default & clears DB map
  await resetRolePluginPermissions(db, 'tn_a', 'bh-perm-demo', 'tenant_admin');
  const map = await getRolePluginPermissionsMap(db, 'tn_a', 'bh-perm-demo', 'tenant_admin');
  assert.deepEqual(map, {});
  assert.equal(
    await hasPluginPermission(db, { role: 'tenant_admin', tenantId: 'tn_a', pluginId: 'bh-perm-demo', permissionCode: 'view' }),
    false
  );

  // 8. Privilege escalation guard: cannot overwrite super_admin permissions
  await assert.rejects(
    () =>
      setRolePluginPermissions(db, {
        tenantId: 'tn_a',
        pluginId: 'bh-perm-demo',
        roleName: 'super_admin',
        allowedCodes: [],
        allCodes: ['view'],
        actorEmail: 'attacker@example.com',
      }),
    /Super Admin/i
  );
}

test('Phase 4D Plugin Permissions (SQLite): deny-by-default, grants, instant invalidation, tenant isolation, reset', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p4d-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  try {
    await runPermissionsSuite(db, workDir);
  } finally {
    await db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

for (const [label, envVar] of [
  ['MariaDB', 'TEST_MARIADB_URL'],
  ['MySQL', 'TEST_MYSQL_URL'],
] as const) {
  const url = process.env[envVar];
  test(
    `Phase 4D Plugin Permissions (Live ${label}): deny-by-default, grants, instant invalidation, tenant isolation, reset`,
    { skip: !url ? `${envVar} not set in this environment` : false },
    async () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-p4d-${label.toLowerCase()}-`));
      const prefix = `bhr${String(Date.now()).slice(-5)}_`;
      const db = new MariaDbAdapter(parseMysqlUrl(url!, prefix));
      try {
        await runPermissionsSuite(db, workDir);
      } finally {
        const tables = await db.listTables();
        for (const t of tables) {
          if (t.startsWith(prefix)) {
            await db.executeDdl(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
          }
        }
        await db.close();
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }
  );
}
