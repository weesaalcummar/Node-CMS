# Changelog

## 1.1.0 — 2026-12-27

Enterprise Update 01 for BasketHunt Enterprise CMS:

- **Routing & Domain Architecture**: Public website landing page served at `/` even for authenticated admins; `/login`, `/super-admin`, `/admin` (`/admin/users`, `/admin/branding`, `/admin/ip-security`, `/admin/audit`, `/admin/settings`), `/app`, `/modules`, and `/updates`, with legacy `/tenant/*` redirects preserved
- **Administration & Module Center**: Removed legacy Central Management, Connected Applications popover, and Public SEO Gateway admin navigation; added collapsible Module Center populated dynamically from installed detachable modules with All Modules (`/modules`)
- **Branding & Multi-Tenant Isolation**: Default remote BasketHunt logo (`https://images.baskethunt.com/web-logo.png`), packaged `site-icon.svg` favicon with fallback, independent per-tenant branding, and verified multi-tenant isolation & organization switching
- **Public Website & SEO**: Responsive default gateway landing page replaceable by verified plugins (`slug = 'home'`, `canonical_url = '/'`) without core edits; canonical URLs, JSON-LD structured data, Open Graph/Twitter metadata, `robots.txt`, `sitemap.xml`, and `X-Robots-Tag: noindex, nofollow` on non-public routes
- **Software Update Center & Updater Reliability**:
  - Fixed `npm` binary resolution relative to `process.execPath` (`resolveNpmCommand()`) and partial staging directory cleanup on failure so OLSPanel/PM2/systemd environments without `npm` on default `PATH` no longer fail silently at `0%`
  - Added sanitized actionable `downloadError` reporting, incoming build tracking across same-version builds, installed build exclusion, and `BUILD-INFO.json` inclusion in production release ZIPs
  - Displayed running source build SHA on System Health (`/super-admin`)

## 1.0.0 — 2026-12-25

Initial production-oriented Node.js foundation for BasketHunt Enterprise CMS (Phase 1):

- Stable release bootstrap supervisor (`app.cjs` + `bootstrap/supervisor.mjs`) with crash rollback and marker-based reload
- Fastify modular monolith with strict TypeScript, Nunjucks SSR (autoescape), Helmet CSP, compression, and local HTMX + Alpine.js assets
- MariaDB/MySQL adapter (`mysql2/promise` pooling, TLS, `utf8mb4`, `InnoDB`) and embedded `node:sqlite` adapter for local preview/testing
- Safe SQL statement splitter and version-controlled migration engine with exclusive locks and checksums
- 7-step browser-based installation wizard with setup token verification, DB compatibility tests, conflict detection, and permanent lock
- Local Super Admin authentication (`scrypt`, hashed DB sessions, rotation, revocation, CSRF, sliding-window rate limiting)
- Minimal real-data administration dashboard, Essential Settings, My Profile, redacted logs, and audit trail
- Signed ZIP Update Center with Ed25519 signature validation, SHA-256 checksums, hardened streaming archive extractor, pure-Node recoverable backups, persistent job progress, auto-rollback, and manual rollback
- Offline package builder & signing utility (`tools/update-builder.ts`)
- Deliverable packages: `baskethunt-cms-1.0.0.zip` and separate signed test upgrade `baskethunt-cms-1.0.1.zip`
