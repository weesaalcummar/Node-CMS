# BasketHunt Enterprise CMS — Single-File Bootstrap Installer Guide

Upload **one file (`app.cjs`)** to install BasketHunt Enterprise CMS on Ubuntu Linux x64 with Node.js 24 or 26 and OpenLiteSpeed / OLSPanel — **no terminal commands, no `npm install`, no `npm run build`, and no GitHub PAT required** for fresh public installations.

## Customer Installation (OLSPanel / OpenLiteSpeed)
1. Download `app.cjs` (and optionally verify `app.cjs.sha256`) from the latest stable GitHub Release:
   `https://github.com/weesaalcummar/Node-CMS/releases/latest`
2. Upload `app.cjs` into an empty Node.js application directory.
3. Select **Node.js 24 or 26** and set **Startup File** to `app.cjs`.
4. Start or restart the Node.js application.
5. Open your domain in a browser. A branded progress page displays live download/extraction progress and automatically redirects to `/install`.
6. Complete the browser-based installation wizard (database + Super Admin account).

## Hosting Prerequisite Note
If your OpenLiteSpeed/OLSPanel host requires a `log/` directory before starting Node.js (`lsnode.js`), ensure it exists (or let the panel initialize it). Once `app.cjs` begins executing, it automatically creates `log/stderr.log` (never truncating an existing log) and all required `private/` runtime directories.

## Subsequent Restarts & Updates
- Once installed, `app.cjs` boots the installed CMS directly with **zero GitHub requests** and **zero redownloads** (offline restarts supported).
- Existing installations continue using **Super Admin → Update Center** as before.

## Failure Recovery
- **Network / GitHub outage:** Safe retry with backoff; restart the Node.js app to retry cleanly.
- **Invalid signature or corrupt archive:** Rejected **before** extraction or activation; existing installations remain untouched.
- **Interrupted installation:** Staged files stay inside `private/bootstrap/` and never overwrite an active release.
