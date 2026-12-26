# OpenLiteSpeed / OLS Panel Deployment Guide

BasketHunt Enterprise CMS is packaged with a prebuilt `dist/` folder and a stable CommonJS launcher (`app.cjs`) compatible with OpenLiteSpeed Node.js hosting without requiring Docker, PM2, Go, or PHP.

## Hosting Requirements

- Node.js 20+ LTS (verified on Node.js v22.24.0)
- MariaDB 10.6+ or MySQL 8.0+ (`utf8mb4`, `InnoDB`)
- Write access to `shared/` (or `private/`) and `releases/` inside the app root
- No root privileges required during normal operation

## Setup Steps

1. Extract `baskethunt-cms-1.0.0.zip` into the application directory (e.g. `/home/<user>/cms`).
2. Run `npm ci --omit=dev` once (or upload pre-installed `node_modules` matching the host OS/architecture).
3. In OLS Panel, configure the Node.js application:
   - **Application root:** `/home/<user>/cms`
   - **Startup file:** `app.cjs`
   - **Node version:** 22.x LTS
   - **Environment variables:** `NODE_ENV=production`, `TRUST_PROXY=true`, `COOKIE_SECURE=true`, `COOKIE_SAMESITE=lax`, `BH_UPDATE_PUBLIC_KEY_FILE=/path/to/production.pub.pem`
   - **Port or socket:** Use `PORT` or `SOCKET_PATH` provided by the panel.
4. Restrict public access temporarily until initial browser installation completes, then open your site URL to complete the 4-step installer.
5. Configure reverse proxy HTTPS termination and forward `X-Forwarded-Proto` and `X-Forwarded-For`.
6. Never expose `private/`, `shared/`, `releases/`, `src/`, `bootstrap/`, `.env`, or `current-release.json` directly via static web server rules; let Fastify serve only `/assets/*` from `public/assets/`.

## Zero-PM2 Update & Reload Mechanism

Ordinary CMS updates do **not** require an OpenLiteSpeed restart or server-wide reload:
- `bootstrap/supervisor.mjs` monitors `shared/update-state/restart.request` (polling every 1000ms) and also listens to `SIGHUP`.
- When an update completes, the Update Engine switches `current-release.json` atomically and writes `restart.request`.
- The supervisor gracefully closes the active Fastify server, clears the marker, and dynamically imports the new release directory (`releases/<version>/dist/src/server.js`).
- If the new release throws during startup, `supervisor.mjs` automatically restores `previousVersion` in `current-release.json` and restarts the prior working release.

## Remaining Hosting-Specific Items to Verify on Target Server

- Confirm exact OLS Panel Node.js App Runner startup timeout and memory limits.
- Confirm MariaDB host/TLS certificate configuration and user privileges (`CREATE`, `INSERT`, `UPDATE`, `DELETE`, `ALTER`, `DROP`, `INDEX`).
- Verify OLS static rewrite rules do not bypass Fastify for non-public paths.
