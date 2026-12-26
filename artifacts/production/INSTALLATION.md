# BasketHunt Enterprise CMS v1.0.0 — Production Deployment Guide (OLSPanel / OpenLiteSpeed / Linux x64)

## Package Contents
- Archive: `BasketHunt-CMS-v1.0.0-linux-x64.zip`
- Startup File: `app.cjs`
- Runtime: Node.js 20 / 22 / 24 (Linux x64)
- Database: MariaDB 10.6+ or MySQL 8.0+

This archive is **precompiled** and includes **production-only `node_modules/`**, compiled `dist/` server & migrations, templates (`views/`), static assets (`public/`), and required empty runtime directories (`log/stderr.log`, `private/*`). No server-side `npm install` or TypeScript compilation is required.

---

## Fresh Installation (OLSPanel / OpenLiteSpeed)
1. Upload `BasketHunt-CMS-v1.0.0-linux-x64.zip` into your website's Node.js application root directory.
2. Extract the archive directly into the application root (verify `app.cjs`, `package.json`, `dist/`, `node_modules/`, and `log/stderr.log` sit at the root — no extra nested folder).
3. In OLSPanel Node.js Application settings:
   - **Node.js Version**: `24` (or `20+` / `22+`)
   - **Startup File**: `app.cjs`
   - **Application Mode**: `production`
4. Verify folder write access for the Node.js app user (mode `750`, never `777`) on `log/`, `private/`, and `releases/`.
5. Start / Restart the application in OLSPanel.
6. Visit your domain to open `/install` and complete the MariaDB/MySQL setup wizard.

---

## Protecting Existing Installations During Upgrades
- **Never overwrite** an existing live site's `private/` (or `shared/`) folder or database tables with a fresh archive.
- For upgrading an already-installed site, use the **Update Center** (`/updates`) with a signed Update Package generated via `npm run update:build`.
- Signed update packages deploy strictly into `releases/<version>/` and preserve:
  - `private/config/app.json` (database credentials, session secret, installation lock)
  - Existing database records, tenants, administrator accounts, RBAC policies, plugins, and branding
  - Uploaded media, email/OAuth/SAML settings, backups, and `log/stderr.log`
