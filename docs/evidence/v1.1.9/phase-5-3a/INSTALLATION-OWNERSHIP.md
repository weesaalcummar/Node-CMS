# Installation Ownership Verification (Phase 5.3A)

## Design Summary
BasketHunt Enterprise CMS prevents unauthorized visitors from claiming an uninstalled customer installation **without** requiring SSH, terminal commands, an external BasketHunt account, default passwords, or a shared universal secret.

## Implementation
- Module: `src/installer/ownership.ts`
- Routes: `src/installer/installer-routes.ts` (`POST /install/verify-ownership`, enforced on `POST /install/test-db`, `POST /install/validate-update-key`, and `POST /install/execute`)
- Cleanup: `src/installer/installer-service.ts` calls `clearInstallOwnershipArtifacts()` immediately after `configStore.save()`
- UI: `views/installer/wizard.njk` + `public/assets/js/cms.js`

## How Hosting Owners Complete Verification (No SSH Required)
1. Upload and extract the zero-install package and start `app.cjs` in OLSPanel / OpenLiteSpeed.
2. On first boot in production mode (`NODE_ENV=production` or `BH_REQUIRE_INSTALL_TOKEN=true`), the CMS automatically creates a unique 256-bit random setup token at `private/config/install-token.txt` (file mode `0600`).
3. Open your hosting panel **File Manager**, view `private/config/install-token.txt`, and copy the 64-character token.
4. Visit your domain (`/install`), paste the token into **Verify Installation Ownership**, and click **Verify Ownership**.
5. The server verifies the token using constant-time `crypto.timingSafeEqual`, creates a signed `HttpOnly` `bh_install_session` cookie bound to `private/config/install-session.json` (TTL: 2 hours), and prevents concurrent takeover from other browser sessions.
6. Upon installation completion, both `install-token.txt` and `install-session.json` are deleted and `/install*` is permanently locked (`GET /install` redirects to `/login`; `POST /install/execute` returns HTTP `403`).
