import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import nunjucks from 'nunjucks';

function renderAdminSidebar(opts: {
  panelMode: 'tenant_admin' | 'super_admin';
  isSuperAdmin: boolean;
  compiledPluginMenus: Array<{ label: string; path: string; scope: string }>;
}) {
  const env = nunjucks.configure(path.join(process.cwd(), 'views'), { autoescape: true });
  env.addGlobal('cmsAsset', (p: string) => `/cms-assets/${p}`);
  env.addFilter('initials', (v: string) => String(v || 'U').slice(0, 2).toUpperCase());
  return env.render('layouts/admin.njk', {
    panelMode: opts.panelMode,
    isSuperAdmin: opts.isSuperAdmin,
    compiledPluginMenus: opts.compiledPluginMenus,
    activeNav: 'tenant-users',
    csrfToken: 'test-csrf',
    siteName: 'BasketHunt CMS',
    cmsVersion: '2.1.0',
    moduleLinks: [],
    authorizedTenants: [],
    activeTenant: { tenant_id: 'tn_1', name: 'Primary Tenant' },
    session: { fullName: 'Admin User', email: 'admin@test.local', role: opts.isSuperAdmin ? 'super_admin' : 'tenant_admin' },
  });
}

describe('v2.1.0 Admin Center sidebar ordering', () => {
  it('0 plugins: renders Application Admin followed by Back to Super Admin (no empty Applications group)', () => {
    const html = renderAdminSidebar({
      panelMode: 'tenant_admin',
      isSuperAdmin: true,
      compiledPluginMenus: [],
    });
    const appAdminIdx = html.indexOf('<span class="bh-nav-group-label">Application Admin</span>');
    const backIdx = html.indexOf('<span>Back to Super Admin</span>');
    assert.ok(appAdminIdx > -1);
    assert.ok(backIdx > appAdminIdx);
    assert.equal(html.includes('<span class="bh-nav-group-label">Applications</span>'), false);
  });

  it('1 plugin: places plugin menu above Application Admin and Back to Super Admin', () => {
    const html = renderAdminSidebar({
      panelMode: 'tenant_admin',
      isSuperAdmin: true,
      compiledPluginMenus: [{ label: 'PIM', path: '/app/pim', scope: 'tenant_admin' }],
    });
    const pimIdx = html.indexOf('<span>PIM</span>');
    const appAdminIdx = html.indexOf('<span class="bh-nav-group-label">Application Admin</span>');
    const backIdx = html.indexOf('<span>Back to Super Admin</span>');
    assert.ok(pimIdx > -1);
    assert.ok(appAdminIdx > pimIdx, 'Application Admin must come after PIM');
    assert.ok(backIdx > appAdminIdx, 'Back to Super Admin must come after Application Admin');
  });

  it('multiple plugins: preserves plugin order and always puts Application Admin last before Back to Super Admin', () => {
    const html = renderAdminSidebar({
      panelMode: 'tenant_admin',
      isSuperAdmin: true,
      compiledPluginMenus: [
        { label: 'PIM', path: '/app/pim', scope: 'tenant_admin' },
        { label: 'Inventory', path: '/app/inventory', scope: 'tenant_admin' },
        { label: 'POS', path: '/app/pos', scope: 'tenant_admin' },
        { label: 'Future Analytics', path: '/app/future-analytics', scope: 'tenant_admin' },
      ],
    });
    const idxPim = html.indexOf('<span>PIM</span>');
    const idxInv = html.indexOf('<span>Inventory</span>');
    const idxPos = html.indexOf('<span>POS</span>');
    const idxFut = html.indexOf('<span>Future Analytics</span>');
    const idxAdmin = html.indexOf('<span class="bh-nav-group-label">Application Admin</span>');
    const idxBack = html.indexOf('<span>Back to Super Admin</span>');

    assert.ok(idxPim > -1 && idxInv > idxPim && idxPos > idxInv && idxFut > idxPos);
    assert.ok(idxAdmin > idxFut, 'Application Admin must appear after all plugins');
    assert.ok(idxBack > idxAdmin, 'Back to Super Admin must appear after Application Admin');
  });

  it('non-super-admin hides Back to Super Admin while keeping Application Admin last', () => {
    const html = renderAdminSidebar({
      panelMode: 'tenant_admin',
      isSuperAdmin: false,
      compiledPluginMenus: [{ label: 'PIM', path: '/app/pim', scope: 'tenant_admin' }],
    });
    assert.ok(html.indexOf('<span>PIM</span>') < html.indexOf('<span class="bh-nav-group-label">Application Admin</span>'));
    assert.equal(html.includes('<span>Back to Super Admin</span>'), false);
  });

  it('Super Admin sidebar remains unchanged (Core Infrastructure first)', () => {
    const html = renderAdminSidebar({
      panelMode: 'super_admin',
      isSuperAdmin: true,
      compiledPluginMenus: [{ label: 'PIM', path: '/app/pim', scope: 'super_admin' }],
    });
    const coreIdx = html.indexOf('<span class="bh-nav-group-label">Core Infrastructure</span>');
    const appsIdx = html.indexOf('<span class="bh-nav-group-label">Applications</span>');
    assert.ok(coreIdx > -1 && appsIdx > coreIdx);
  });
});
