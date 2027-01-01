# Phase 5.6 — OLSPanel Staging Readiness Checklist

- [ ] Target host: Ubuntu Linux x64, OpenLiteSpeed + `lsnode.js`, Node.js 26, MariaDB 10.11.
- [ ] Extract `BasketHunt-CMS-v1.1.8-linux-x64.zip` to staging app directory (no `npm install`, no `npm run build`).
- [ ] Verify hosting-user ownership on `log/`, `private/`, and `storage/`.
- [ ] Confirm `log/stderr.log` exists (0 bytes before first boot) and is NOT truncated on subsequent restarts.
- [ ] Select `app.cjs` as startup file and start **only** the individual staging Node.js application.
- [ ] Complete browser installer at `/install` against staging MariaDB 10.11 database.
- [ ] Verify login page design (`165px` centered logo, `"Sign in to continue"`, `18px`/`400`).
- [ ] Verify strict CSP headers (zero `script-src-attr` console errors) and `1024×768` Tenant Admin layout (zero horizontal overflow).
- [ ] Test creating & restoring an encrypted backup via Update Center UI.
- [ ] Test signed manual update ZIP upload, application-specific restart, and automatic rollback recovery.
