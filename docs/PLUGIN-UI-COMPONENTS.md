# Shared CMS UI Components for Plugins

Plugins rendered via `sdk.renderAdminView(req, reply, { ... })` automatically inherit the CMS stylesheet, Inter/system font stack, responsive layout, dark sidebar, and `#FF6B00` accent color. **Do not bundle duplicate CSS frameworks or frontend libraries.**

## Page Header & Layout
```html
<div class="bh-page-head">
  <div>
    <h1 class="bh-page-title">Items</h1>
    <p class="bh-page-subtitle">Manage tenant-scoped items.</p>
  </div>
  <div class="bh-actions-row">
    <a href="/admin/my-plugin/new" class="bh-btn bh-btn-primary bh-btn-sm">Create Item</a>
  </div>
</div>
```

## Cards & KPI Stats
```html
<section class="bh-panel">
  <div class="bh-panel-header">
    <h2 class="bh-panel-title">Overview</h2>
  </div>
  <div class="bh-panel-body">Content</div>
</section>
```

## Tables
```html
<div class="bh-table-wrap">
  <table class="bh-table">
    <thead><tr><th>Name</th><th>Status</th><th style="text-align:right;">Actions</th></tr></thead>
    <tbody>
      <tr>
        <td>Example</td>
        <td><span class="bh-pill bh-pill-ok">Active</span></td>
        <td style="text-align:right;"><button class="bh-btn bh-btn-secondary bh-btn-sm">Edit</button></td>
      </tr>
    </tbody>
  </table>
</div>
```

## Status Pills, Alerts, Forms & Buttons
- **Buttons:** `.bh-btn`, `.bh-btn-primary` (`#FF6B00`), `.bh-btn-secondary`, `.bh-btn-danger`, `.bh-btn-sm`
- **Status Pills:** `.bh-pill`, `.bh-pill-ok`, `.bh-pill-warn`, `.bh-pill-error`, `.bh-pill-slate`
- **Alerts:** `.bh-alert`, `.bh-alert-ok`, `.bh-alert-warn`, `.bh-alert-error`
- **Forms:** `.bh-form-grid`, `.bh-form-stack`, `.bh-field`, `.bh-label`, `.bh-input`, `.bh-select`, `.bh-textarea`, `.bh-hint`
- **Tabs:** `.bh-tabs-bar`, `.bh-tab-btn`, `.bh-tab-btn.active`, `.bh-tab-count`
- **Empty State:** `<div class="bh-empty">No records yet.</div>`
- **Grids:** `.bh-grid-2`, `.bh-grid-3`, `.bh-grid-4`
- **Typography Helpers:** `.mono`, `.tabular`

## Security Rules for Views
- Escape all dynamic user input before interpolating into `bodyHtml`.
- Avoid inline `onclick=` attributes; use `addEventListener` or Alpine.js directives.
- Always include `<input type="hidden" name="_csrf" value="..." />` on POST forms and validate with `sdk.requireCsrf(req, token)`.
