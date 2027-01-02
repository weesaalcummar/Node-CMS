# Migrating Existing Plugins to BasketHunt Enterprise CMS v2.1.0 (SDK v1.1)

## Checklist
1. **Update `maxCmsVersion`** in `plugin.json`:
   - Remove `"maxCmsVersion": "1.9.9"` (or raise to `"2.9.9"` / omit it).
   - Keep `"minCmsVersion": "1.0.0"` (or `"2.1.0"` if requiring SDK v1.1 features).
2. **Optional `sdkVersion`:**
   - Add `"sdkVersion": ">=1.1.0"` if you require `registerAdminRoute`, `renderAdminView`, `registerMenuGroup`, or the service registry.
3. **Use native `/admin/{mount}` integration:**
   - Add `"adminMount": "your-slug"` in `plugin.json` (must not conflict with reserved core routes).
   - Register routes with `sdk.registerAdminRoute('GET', '/admin/your-slug', handler)`.
   - Render pages using `sdk.renderAdminView(req, reply, { title, topbarTitle, activeNav, bodyHtml })`.
   - Register your collapsible menu group using `sdk.registerMenuGroup({ id, label, icon, order, scope, routePrefix, items })`.
4. **Drop mandatory signing boilerplate (optional):**
   - `checksums.json` and `signature.json` are no longer required for upload. You may keep them as optional integrity metadata.
5. **Use the service registry for cross-plugin calls:**
   - Replace direct queries against another plugin's database tables with `sdk.registerService()` / `sdk.getService()`.
6. **Verify SQL portability (if supporting SQLite alongside MariaDB/MySQL):**
   - Avoid MySQL-only SQL functions like `GREATEST()` (use standard `MAX(a, b)` or JS fallback).
   - Keep all migrations idempotent (`CREATE TABLE IF NOT EXISTS`).
7. **Package cleanly & bump SemVer version:**
   - Upload via **Super Admin → Plugin Center → Upload**. Plugins auto-activate on install and reload automatically on supervised production hosts.
