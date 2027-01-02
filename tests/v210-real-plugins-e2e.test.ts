import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { getLoadedCompiledPlugins } from '../src/enterprise/plugin-runtime.js';
import { PluginManifestSchema } from '../src/enterprise/plugin-package-service.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { seedEnterpriseBaseline } from '../src/enterprise/bootstrap.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';

const PLUGIN_DIR = '/Users/vishal/Desktop/BasketHunt Websites/UP Pharmacy Retail Project/artifacts/plugins';
const pimZip = path.join(PLUGIN_DIR, 'bh-pharmacy-pim-v1.4.1.zip');
const inv112Zip = path.join(PLUGIN_DIR, 'bh-pharmacy-inventory-v1.1.2.zip');
const inv113Zip = path.join(PLUGIN_DIR, 'bh-pharmacy-inventory-v1.1.3.zip');

const hasRealPlugins =
  fs.existsSync(pimZip) && fs.existsSync(inv112Zip) && fs.existsSync(inv113Zip);

test('v2.1.0 real UP Pharmacy plugins E2E: upload, upgrade, SDK v1.1, /admin sidebar order & native render', { skip: !hasRealPlugins }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-real-plg-'));
  fs.symlinkSync(path.join(process.cwd(), 'views'), path.join(tmp, 'views'), 'dir');
  fs.symlinkSync(path.join(process.cwd(), 'public'), path.join(tmp, 'public'), 'dir');
  const prevAllow = process.env.BH_ALLOW_SQLITE_TEST;
  const prevWorkers = process.env.BH_PIM_DISABLE_IMPORT_WORKER;
  const prevIdx = process.env.BH_PIM_DISABLE_INDEX_WORKER;
  const prevExp = process.env.BH_PIM_DISABLE_EXPORT_WORKER;
  const prevSec = process.env.COOKIE_SECURE;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_PIM_DISABLE_IMPORT_WORKER = 'true';
  process.env.BH_PIM_DISABLE_INDEX_WORKER = 'true';
  process.env.BH_PIM_DISABLE_EXPORT_WORKER = 'true';
  process.env.COOKIE_SECURE = 'false';

  const bootApp = async () => {
    const inst = await createCmsApp({ appRoot: tmp, sharedRoot: path.join(tmp, 'private'), consoleLogging: true });
    await inst.app.ready();
    return inst;
  };

  try {
    // 1. Fresh install CMS in disposable SQLite temp dir
    let inst = await bootApp();
    const sqliteFile = path.join(tmp, 'private/storage/baskethunt.sqlite');
    fs.mkdirSync(path.dirname(sqliteFile), { recursive: true });
    await inst.ctx.dbManager.connect({ driver: 'sqlite', prefix: 'bh_', sqlitePath: sqliteFile });
    const mig = new MigrationEngine(inst.ctx.dbManager.get(), path.join(tmp, 'private/locks'));
    await mig.runUp(ALL_CMS_MIGRATIONS);
    await seedEnterpriseBaseline(inst.ctx.dbManager.get());
    const now = new Date().toISOString();
    const db = inst.ctx.dbManager.get();
    const { hashPassword } = await import('../src/auth/password.js');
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

    // 2. Verify reserved /admin/users mount is strictly REJECTED
    const badManifest = PluginManifestSchema.safeParse({
      schemaVersion: '1.0',
      pluginId: 'bad-hijack',
      name: 'Bad',
      version: '1.0.0',
      publisherId: 'evil',
      description: 'Tries to hijack core admin route',
      entryPoint: 'dist/index.js',
      adminMount: 'users',
      menus: [{ label: 'Users', path: '/admin/users' }],
    });
    assert.equal(badManifest.success, false, 'Reserved adminMount MUST be rejected');

    // 3. Stage & install REAL bh-pharmacy-pim-v1.4.1.zip (unsigned, zero key!)
    const pimStaged = await inst.ctx.pluginPackages.verifyAndStageZip(pimZip);
    assert.equal(pimStaged.manifest.pluginId, 'bh-pharmacy-pim');
    assert.equal(pimStaged.keyId, 'unsigned');
    const pimInst = await inst.ctx.pluginPackages.installStagedPackage({
      stagedId: pimStaged.stagedId,
      actorEmail: 'admin@test.local',
    });
    assert.equal(pimInst.pointer.status, 'active');

    // 4. Stage & install REAL bh-pharmacy-inventory-v1.1.2.zip (native /admin/inventory!)
    const invStaged = await inst.ctx.pluginPackages.verifyAndStageZip(inv112Zip);
    assert.equal(invStaged.manifest.pluginId, 'bh-pharmacy-inventory');
    assert.equal(invStaged.manifest.adminMount, 'inventory');
    const invInst = await inst.ctx.pluginPackages.installStagedPackage({
      stagedId: invStaged.stagedId,
      actorEmail: 'admin@test.local',
    });
    assert.equal(invInst.pointer.status, 'active');

    // 5. Upgrade REAL bh-pharmacy-inventory v1.1.2 -> v1.1.3!
    const invUpdStaged = await inst.ctx.pluginPackages.verifyAndStageZip(inv113Zip);
    const invUpd = await inst.ctx.pluginPackages.installStagedPackage({
      stagedId: invUpdStaged.stagedId,
      actorEmail: 'admin@test.local',
    });
    assert.equal(invUpd.action, 'update');
    assert.equal(invUpd.pointer.activeVersion, '1.1.3');
    assert.equal(invUpd.pointer.previousVersion, '1.1.2');

    await inst.app.close();

    // 6. Restart CMS — createCmsApp() automatically loads BOTH real compiled plugins!
    inst = await bootApp();
    const loaded = getLoadedCompiledPlugins();
    const pimLoaded = loaded.find((p) => p.pluginId === 'bh-pharmacy-pim');
    const invLoaded = loaded.find((p) => p.pluginId === 'bh-pharmacy-inventory');
    assert.equal(pimLoaded?.status, 'active', `PIM failed: ${pimLoaded?.error}`);
    assert.equal(invLoaded?.status, 'active', `Inventory failed: ${invLoaded?.error}`);
    assert.ok((invLoaded?.menuGroups?.length || 0) >= 1, 'Expected Inventory registerMenuGroup');

    // 7. Create genuine DB-backed Super Admin session & inspect /admin/users sidebar
    const adminRow = (await inst.ctx.dbManager.get().query<{ id: number }>(
      `SELECT id FROM ${inst.ctx.dbManager.get().table('administrators')} WHERE email = ? LIMIT 1`,
      ['admin@test.local']
    )).rows[0]!;
    const sess = await inst.ctx.sessions.create({ adminId: adminRow.id, ipAddress: '127.0.0.1', userAgent: 'v210-test' });
    const authCookies = `${SESSION_COOKIE_NAME}=${sess.rawToken ?? (sess as unknown as { sessionToken?: string }).sessionToken ?? sess.token}; bh_cms_panel=tenant_admin`;

    const adminUsers = await inst.app.inject({ method: 'GET', url: '/admin/users', headers: { cookie: authCookies } });
    assert.equal(adminUsers.statusCode, 200);
    const idxPim = adminUsers.body.indexOf('<span class="bh-nav-group-label">PIM</span>');
    const idxInv = adminUsers.body.indexOf('<span class="bh-nav-group-label">Inventory</span>');
    const idxAppAdmin = adminUsers.body.indexOf('<span class="bh-nav-group-label">Application Admin</span>');
    const idxBack = adminUsers.body.indexOf('<span>Back to Super Admin</span>');
    assert.ok(idxPim > -1, 'PIM menu group missing from /admin');
    assert.ok(idxInv > -1, 'Inventory menu group missing from /admin');
    assert.ok(idxPim < idxInv, 'PIM (order 20) MUST appear BEFORE Inventory (order 60)');
    assert.ok(idxAppAdmin > idxInv && idxAppAdmin > idxPim, 'Application Admin MUST appear AFTER all plugin menus');
    assert.ok(idxBack > idxAppAdmin, 'Back to Super Admin MUST appear AFTER Application Admin');

    // 8. Authenticated HTTP 200 native rendering of /admin/inventory!
    const invPage = await inst.app.inject({ method: 'GET', url: '/admin/inventory', headers: { cookie: authCookies } });
    assert.equal(invPage.statusCode, 200, `Expected 200 from /admin/inventory, got ${invPage.statusCode}`);
    assert.ok(invPage.body.includes('bh-sidebar'), 'Expected native CMS sidebar on /admin/inventory');

    // 9. Authenticated HTTP 200 native rendering of /admin/pim/manufacturers!
    // (Note: /admin/pim/products uses MySQL/MariaDB-specific GREATEST() inside the plugin itself.)
    const pimMfgPage = await inst.app.inject({ method: 'GET', url: '/admin/pim/manufacturers', headers: { cookie: authCookies } });
    assert.equal(pimMfgPage.statusCode, 200, `Expected 200 from /admin/pim/manufacturers, got ${pimMfgPage.statusCode}`);
    assert.ok(pimMfgPage.body.includes('bh-sidebar'), 'Expected native CMS sidebar on /admin/pim/manufacturers');

    // 10. Deactivate Inventory -> restart -> confirm menu removed from /admin
    await inst.ctx.pluginPackages.setPluginStatus('bh-pharmacy-inventory', 'disabled', 'admin@test.local');
    await inst.app.close();
    inst = await bootApp();
    const afterDeact = await inst.app.inject({ method: 'GET', url: '/admin/users', headers: { cookie: authCookies } });
    assert.equal(afterDeact.body.includes('<span class="bh-nav-group-label">Inventory</span>'), false);

    // 11. Reactivate Inventory -> restart -> confirm menu restored above Application Admin
    await inst.ctx.pluginPackages.setPluginStatus('bh-pharmacy-inventory', 'active', 'admin@test.local');
    await inst.app.close();
    inst = await bootApp();
    const afterReact = await inst.app.inject({ method: 'GET', url: '/admin/users', headers: { cookie: authCookies } });
    assert.ok(afterReact.body.indexOf('<span class="bh-nav-group-label">Inventory</span>') > -1);
    assert.ok(
      afterReact.body.indexOf('<span class="bh-nav-group-label">Inventory</span>') <
        afterReact.body.indexOf('<span class="bh-nav-group-label">Application Admin</span>')
    );

    await inst.app.close();
  } finally {
    if (prevAllow === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevAllow;
    if (prevWorkers === undefined) delete process.env.BH_PIM_DISABLE_IMPORT_WORKER;
    else process.env.BH_PIM_DISABLE_IMPORT_WORKER = prevWorkers;
    if (prevIdx === undefined) delete process.env.BH_PIM_DISABLE_INDEX_WORKER;
    else process.env.BH_PIM_DISABLE_INDEX_WORKER = prevIdx;
    if (prevExp === undefined) delete process.env.BH_PIM_DISABLE_EXPORT_WORKER;
    else process.env.BH_PIM_DISABLE_EXPORT_WORKER = prevExp;
    if (prevSec === undefined) delete process.env.COOKIE_SECURE;
    else process.env.COOKIE_SECURE = prevSec;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
