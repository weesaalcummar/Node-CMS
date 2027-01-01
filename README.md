# BasketHunt Enterprise CMS

Lightweight, standalone Node.js modular CMS foundation built with TypeScript (strict), Fastify, Nunjucks (autoescape SSR), HTMX, Alpine.js, and MariaDB/MySQL compatibility (plus built-in Node.js `node:sqlite` support for local preview and disposable automated testing).

## DOWNLOAD BASKETHUNT ENTERPRISE CMS

| Package | Purpose | Notes |
| --- | --- | --- |
| **Single-File Bootstrap Installer** ([`app.cjs`](https://github.com/weesaalcummar/Node-CMS/releases/latest/download/app.cjs) · [SHA-256](https://github.com/weesaalcummar/Node-CMS/releases/latest/download/app.cjs.sha256)) | Simplest new OLSPanel / OpenLiteSpeed Linux x64 install | Upload **one file (`app.cjs`, ~41 KB)**, set as startup file, start app — automatically downloads, verifies Ed25519 signature, and extracts the latest stable CMS (no terminal, no `npm install`, no GitHub PAT) |
| **Fresh Installation ZIP** (`BasketHunt-CMS-v*-linux-x64.zip`) | Complete offline Linux x64 install | Precompiled, includes production `node_modules/` and empty `log/stderr.log` — no `npm install` or build required |
| **Update ZIP** (`BasketHunt-CMS-v*-update.zip`) | Upgrading an existing installation | Upload in **Update Center**; excludes `log/`, `private/`, and `shared/` so customer data is preserved |
| **`production` Branch ZIP** | Precompiled deployment tree | Built automatically by GitHub Actions (GitHub ZIP adds a wrapper folder) |
| **`main` Branch Source** | Development source code | Requires `npm install && npm run build` |

### OLSPanel Zero-Install Walkthrough (No Terminal Required)
1. Download the precompiled Fresh Installation ZIP (or `production` branch ZIP).
2. Upload and extract it inside your application directory.
3. Select **Node.js 24** or **26** in OLSPanel.
4. Set **Startup File** to `app.cjs`.
5. Start the application and open your domain to complete the browser installation wizard at `/install`.

> Note: Existing installations must ALWAYS be updated via the **Update Center** using an Update ZIP — never overwrite an existing directory directly with a Fresh Installation ZIP.

## Phase 1 Scope

- Browser-based 4-step light-mode installation wizard (direct access, automatically disabled after installation)
- Database configuration (MariaDB/MySQL via `mysql2/promise` pooling + optional TLS)
- Super Admin local authentication (`scrypt`, hashed DB sessions, rotation, revocation, CSRF, rate limiting)
- Minimal administration dashboard backed strictly by real runtime and database data
- **Update Center** supporting Ed25519-signed ZIP packages, SHA-256 checksum validation, isolated staging, declarative migrations, verified backups, atomic release switching, persistent job progress, automatic crash/failure rollback, and manual rollback
- Essential system settings, redacted structured logs, and audit history
- Offline update package builder, signer, and validator CLI (`npm run update:build` / `update:validate` / `update:sign` / `update:keygen`)

## Quick Start

```bash
npm install
npm run build
npm start        # Runs node app.cjs (stable bootstrap supervisor)
```

For development:

```bash
npm run dev
```

Open `http://127.0.0.1:3000` in your browser to launch the installation wizard directly. Perform initial installation on a restricted/private deployment URL and complete it promptly; the installer disables itself automatically once complete.

## PHP Reference Availability Report

During initial inspection of `/app`, `/home`, and `/var/www`, none of the neighboring PHP CMS reference directories (`cms.baskethunt.com`, `devcms.baskethunt.com`, `accounts.baskethunt.com`, `cloud.baskethunt.com`) were present or accessible in this environment. No visual parity with unavailable PHP templates is claimed; instead, a clean, responsive, light/dark-mode enterprise administration interface was built locally with zero external CDN dependencies.

## Documentation Index

- `docs/INSTALLATION.md` — First-run web installer walkthrough
- `docs/DEPLOYMENT-OLS.md` — OpenLiteSpeed / OLS Panel Node.js deployment guide
- `docs/ARCHITECTURE.md` — Modular monolith and release/recovery architecture
- `docs/UPDATE-CENTER.md` — Operating the Update Center
- `docs/UPDATE-PACKAGE-SPEC.md` — Update ZIP format specification
- `docs/PACKAGE-SIGNING.md` — Offline Ed25519 signing workflow
- `docs/BACKUP-RESTORE.md` — Backup verification and restoration procedures
- `docs/SECURITY.md` — Security controls and production hardening checklist
- `docs/TESTING.md` — Test coverage and verified execution report
- `docs/PERFORMANCE.md` — Measured HTTP benchmark results
- `docs/CHANGELOG.md` — Version history
