import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { PluginServiceRegistry, CMS_PLUGIN_SDK_VERSION } from '../src/enterprise/plugin-service-registry.js';
import { createCmsApp } from '../src/core/app-factory.js';
import { getLoadedCompiledPlugins } from '../src/enterprise/plugin-runtime.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { seedEnterpriseBaseline } from '../src/enterprise/bootstrap.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';

async function buildStarterPluginZip(outPath: string, opts?: { sdkVersion?: string }) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const manifest = JSON.stringify(
    {
      schemaVersion: '1.0',
      pluginId: 'bh-starter-plugin',
      name: 'BasketHunt Starter Plugin',
      version: '1.0.0',
      publisherId: 'baskethunt-official',
      description: 'Official SDK v1.1 starter plugin demonstrating native admin views, menus, and service registry.',
      entryPoint: 'dist/index.js',
      adminMount: 'starter',
      minCmsVersion: '2.0.0',
      sdkVersion: opts?.sdkVersion || '>=1.1.0',
      nodeVersion: '>=20.0.0',
      permissions: ['starter:read'],
      dependencies: {},
      tenantScope: 'both',
      menus: [
        { label: 'Overview', path: '/admin/starter', scope: 'tenant_admin', activeNav: 'starter-overview', icon: 'layers', order: 10 },
      ],
    },
    null,
    2
  );
  const indexJs = `
export async function register(sdk) {
  sdk.registerService(
    'starter.greeting',
    '1.0.0',
    { greet: (name) => \`Hello, \${name} from SDK v\${sdk.sdkVersion}!\` },
    'Official starter greeting contract'
  );
  sdk.registerMenuGroup({
    id: 'starter',
    label: 'Starter',
    icon: 'layers',
    order: 40,
    scope: 'tenant_admin',
    routePrefix: sdk.adminBasePath,
    defaultExpanded: false,
    items: [
      { label: 'Overview', path: sdk.adminBasePath, scope: 'tenant_admin', activeNav: 'starter-overview', icon: 'layers', order: 10 },
    ],
  });
  sdk.registerAdminRoute('GET', sdk.adminBasePath, async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    const svc = sdk.getService('starter.greeting', '^1.0.0');
    const msg = svc ? svc.greet('Admin') : 'Service unavailable';
    return await sdk.renderAdminView(req, reply, {
      title: 'Starter Plugin',
      topbarTitle: 'Starter Plugin',
      activeNav: 'starter-overview',
      heading: 'Starter Plugin',
      breadcrumbs: [{ label: 'Admin', href: '/admin/users' }, { label: 'Starter' }],
      bodyHtml: \`<section class="bh-panel"><div class="bh-panel-body"><p>\${msg}</p><span class="bh-pill bh-pill-ok">SDK v\${sdk.sdkVersion}</span></div></section>\`,
    });
  });
}
export async function healthCheck(sdk) {
  if (!sdk.hasService('starter.greeting', '^1.0.0')) {
    throw new Error('starter.greeting service missing');
  }
}
`;
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const arc = new ZipArchive({ zlib: { level: 9 } });
    out.on('close', () => resolve());
    arc.on('error', reject);
    arc.pipe(out);
    arc.append(manifest, { name: 'plugin.json' });
    arc.append(indexJs, { name: 'dist/index.js' });
    void arc.finalize();
  });
}

describe('v2.1.0 SDK v1.1, service registry & official starter plugin', () => {
  it('service registry enforces namespacing, SemVer, ownership & cleanup', () => {
    const reg = new PluginServiceRegistry();
    const meta = reg.register({
      ownerPluginId: 'plugin-a',
      name: 'vendor.items',
      version: '1.2.0',
      implementation: { count: () => 42 },
      description: 'Items lookup',
    });
    assert.equal(meta.name, 'vendor.items');
    assert.equal(reg.has('vendor.items', '^1.0.0'), true);
    assert.equal(reg.has('vendor.items', '^2.0.0'), false);
    assert.equal(reg.get<{ count: () => number }>('vendor.items', '^1.2.0')?.count(), 42);
    assert.equal(reg.get('vendor.items', '^2.0.0'), null);
    assert.equal(reg.get('missing.service'), null);

    // Duplicate registration by a different plugin MUST fail
    assert.throws(
      () => reg.register({ ownerPluginId: 'plugin-b', name: 'vendor.items', version: '1.0.0', implementation: {} }),
      /already registered/i
    );
    // Invalid name / version rejected
    assert.throws(
      () => reg.register({ ownerPluginId: 'plugin-a', name: 'BAD NAME', version: '1.0.0', implementation: {} }),
      /invalid service name/i
    );
    assert.throws(
      () => reg.register({ ownerPluginId: 'plugin-a', name: 'vendor.other', version: 'not-semver', implementation: {} }),
      /invalid semver/i
    );

    const removed = reg.unregisterByOwner('plugin-a');
    assert.deepEqual(removed, ['vendor.items']);
    assert.equal(reg.has('vendor.items'), false);
    assert.equal(CMS_PLUGIN_SDK_VERSION, '1.1.0');
  });

  it('builds official starter plugin ZIP, rejects incompatible sdkVersion, installs & renders natively', async () => {
    const starterZip = path.join(process.cwd(), 'artifacts', 'plugins', 'bh-starter-plugin-v1.0.0.zip');
    await buildStarterPluginZip(starterZip);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(starterZip)).digest('hex');
    console.log('STARTER_PLUGIN_SHA256=' + sha);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-starter-e2e-'));
    const incompatZip = path.join(tmp, 'incompat-sdk.zip');
    await buildStarterPluginZip(incompatZip, { sdkVersion: '>=2.0.0' });
    fs.symlinkSync(path.join(process.cwd(), 'views'), path.join(tmp, 'views'), 'dir');
    fs.symlinkSync(path.join(process.cwd(), 'public'), path.join(tmp, 'public'), 'dir');

    const prevAllow = process.env.BH_ALLOW_SQLITE_TEST;
    const prevSec = process.env.COOKIE_SECURE;
    process.env.BH_ALLOW_SQLITE_TEST = 'true';
    process.env.COOKIE_SECURE = 'false';

    try {
      let inst = await createCmsApp({ appRoot: tmp, sharedRoot: path.join(tmp, 'private'), consoleLogging: false });
      await inst.app.ready();
      const sqliteFile = path.join(tmp, 'private/storage/baskethunt.sqlite');
      fs.mkdirSync(path.dirname(sqliteFile), { recursive: true });
      await inst.ctx.dbManager.connect({ driver: 'sqlite', prefix: 'bh_', sqlitePath: sqliteFile });
      const mig = new MigrationEngine(inst.ctx.dbManager.get(), path.join(tmp, 'private/locks'));
      await mig.runUp(ALL_CMS_MIGRATIONS);
      await seedEnterpriseBaseline(inst.ctx.dbManager.get());
      const now = new Date().toISOString();
      const { hashPassword } = await import('../src/auth/password.js');
      const db = inst.ctx.dbManager.get();
      await db.query(
        `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['Super Admin', 'admin@test.local', await hashPassword('StrongPass123!'), 'super_admin', 'active', now, now]
      );
      inst.ctx.configStore.save({
        product: 'baskethunt-cms',
        installed: true,
        siteName: 'BasketHunt Test',
        version: '2.1.0',
        database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: sqliteFile },
        installedAt: now,
      } as Parameters<typeof inst.ctx.configStore.save>[0]);

      // Reject incompatible sdkVersion >=2.0.0
      await assert.rejects(() => inst.ctx.pluginPackages.verifyAndStageZip(incompatZip), /Plugin SDK >=2\.0\.0/i);

      // Install official starter plugin (unsigned!)
      const staged = await inst.ctx.pluginPackages.verifyAndStageZip(starterZip);
      assert.equal(staged.keyId, 'unsigned');
      await inst.ctx.pluginPackages.installStagedPackage({ stagedId: staged.stagedId, actorEmail: 'admin@test.local' });

      await inst.app.close();
      inst = await createCmsApp({ appRoot: tmp, sharedRoot: path.join(tmp, 'private'), consoleLogging: false });
      await inst.app.ready();

      const loaded = getLoadedCompiledPlugins().find((p) => p.pluginId === 'bh-starter-plugin');
      assert.equal(loaded?.status, 'active', `Starter failed: ${loaded?.error}`);

      const adminRow = (await inst.ctx.dbManager.get().query<{ id: number }>(
        `SELECT id FROM ${inst.ctx.dbManager.get().table('administrators')} WHERE email = ? LIMIT 1`,
        ['admin@test.local']
      )).rows[0]!;
      const sess = await inst.ctx.sessions.create({ adminId: adminRow.id, ipAddress: '127.0.0.1', userAgent: 'starter-test' });
      const cookies = `${SESSION_COOKIE_NAME}=${sess.rawToken}; bh_cms_panel=tenant_admin`;

      const page = await inst.app.inject({ method: 'GET', url: '/admin/starter', headers: { cookie: cookies } });
      assert.equal(page.statusCode, 200);
      assert.ok(page.body.includes('Hello, Admin from SDK v1.1!'));
      assert.ok(page.body.includes('bh-sidebar'));
      assert.ok(
        page.body.indexOf('<span class="bh-nav-group-label">Starter</span>') <
          page.body.indexOf('<span class="bh-nav-group-label">Application Admin</span>')
      );

      await inst.app.close();
    } finally {
      if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
      else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
      if (prevSec === undefined) delete process.env.COOKIE_SECURE;
      else process.env.COOKIE_SECURE = prevSec;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
