# BasketHunt Enterprise CMS v1.1.18 — Zero-Install Production Deployment Guide

This `production` branch contains the precompiled application, compiled database migrations, runtime templates/assets, empty `log/stderr.log`, and pre-bundled Linux x64 production `node_modules/`.

## Target Environment
- Ubuntu Linux (Linux x64, glibc)
- OpenLiteSpeed / OLSPanel Node.js AppServer
- Node.js 24 or 26
- MariaDB 10.11+ or MySQL 8.0+
- Startup file: `app.cjs`

## OLSPanel Installation (No Terminal Required)
1. Download the precompiled Fresh Installation ZIP (or the `production` branch ZIP).
2. Upload and extract it into your hosting application directory.
3. Select Node.js 24 or 26 in OLSPanel.
4. Set **Startup File** to `app.cjs`.
5. Start the application.
6. Open your domain in a browser to complete the installation wizard at `/install`.

**Zero-install:** All required production dependencies and empty `log/stderr.log` are already included — do NOT run `npm install` or `npm run build`.

## Updates & Log Preservation
- Always update existing installations using the **Update Center** with an **Update ZIP** (never overwrite an existing directory with a Fresh Install ZIP).
- Existing `log/stderr.log`, `private/`, `shared/`, customer uploads, credentials, and installed plugins are preserved across supported updates and rollbacks.
