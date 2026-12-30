# OpenLiteSpeed / OLSPanel Verification Checklist

Execute on the target production-like OpenLiteSpeed / OLSPanel host (never run global server restarts):

1. Confirm `app.cjs` starts BasketHunt CMS under Node.js 24/26 with `BH_SAFE_MODE` unset.
2. Confirm `shared/plugins/installed/` is outside the public document root and inaccessible via HTTP.
3. Log in to `/super-admin/plugins` as Super Admin and confirm the **200px** sidebar renders cleanly.
4. Register an active Ed25519 publisher key in **Trusted Publishers**.
5. Upload a signed compiled plugin ZIP, inspect preview, confirm install, and activate.
6. Click **Restart Application** and confirm ONLY this Node.js app restarts (unrelated apps remain up).
7. Verify `/livez` returns HTTP `200` and `/app/<pluginId>` loads cleanly.
8. Verify plugin menus appear in the sidebar and retained data survives a CMS update and rollback.
9. Test `BH_SAFE_MODE=true` boot and confirm `/super-admin/plugins` recovery actions remain accessible.
10. Verify `/super-admin/updates` shows the **Plugin Compatibility** banner accurately.
