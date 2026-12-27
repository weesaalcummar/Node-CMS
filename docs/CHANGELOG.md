# Changelog

## 1.1.5 — 2026-12-27

Enterprise Foundation, Administration Isolation & Core Module Reliability:

- **Automatic Favicon Conversion (`sharp`)**: Favicon picker now accepts JPG, JPEG, PNG, WEBP, ICO, and sanitized SVG; converts valid images atomically into optimized PNG variants (`16x16`, `32x32`, `48x48`, `180x180`, `192x192`, `512x512`) with EXIF orientation, metadata stripping, `contain`/`cover` fit, and fallback preservation on error
- **Compact Enterprise Sidebar**: Removed conflicting `min-height: 38px` CSS override; desktop primary rows `32px`, submenu rows `30px`, `40px` mobile touch targets, and visible keyboard focus indicators
- **Super Admin Route Isolation**: All Super Admin management pages and endpoints moved under `/super-admin/*` (`/super-admin/updates`, `/super-admin/migrations`, `/super-admin/plugins`, `/super-admin/modules`, `/super-admin/design`, `/super-admin/themes`, `/super-admin/media`, `/super-admin/settings/*`), with `302` redirects for authorized legacy GETs, `410 Gone` for retired legacy POSTs, and `403` for non-Super-Admins
- **Accounts & OIDC Hardening**: Issuer+subject external binding, email-only takeover protection (blocked by default unless `email_verified: true` & `allowTrustedEmailLinking: true`), UserInfo `sub` consistency check, `super_admin` escalation guard, and session revocation on role/status changes
- **Communication Center & Background Jobs**: Replaced `HEAD` gateway check with authenticated `GET` (`2xx` only, `authentication_failed` on 401/403); added `dispatchSubChannelMessage()` with idempotency, exponential backoff retries, and strict job handler registry in `JobsAndCacheService`
- **Storage Management & Integration APIs**: Added SHA-256 remote integrity verification during cloud migration, `reconcileTenantStorage()`, HMAC-signed expiring download tokens (`/media/signed/:fileId`), and scoped `/api/v1/communication/send`, `/api/v1/storage/signed-url`, `/api/v1/storage/reconcile` endpoints + `docs/ENTERPRISE-INTEGRATION.md`

## 1.1.3 — 2026-12-27

Critical production dependency & Update Center hotfix:

- **Lockfile & Production Dependency Separation**: Repaired root `package-lock.json` for `npm@11` (Node.js 24.x) cross-platform optional dependencies and updated `tools/prepare-production-tree.mjs` to generate a dedicated production-only `package.json` and `package-lock.json` on the `production` branch (excluding build-time `devDependencies` such as Tailwind CSS, Vite, Rolldown, TypeScript, and Lightning CSS)
- **CI Pipeline Validation**: Removed the `npm@10.9.8` downgrade in `.github/workflows/deploy-production.yml` so CI validates `npm ci --omit=dev` using Node.js 24's bundled `npm` on the exact final production tree and extracted release ZIP
- **Structured Update Center Error Handling & Stage Visibility**: Replaced raw `npm` error banners with structured diagnostics (`Update preparation failed`, `UPDATE_DEPENDENCY_LOCK_MISMATCH`, `Retry`, `Check for a newer release`, `Clear failed staging files`, `Download sanitized diagnostic logs`, collapsible technical details) and retained `lastSuccessfulStage` and `downloadProgress` on failure

## 1.1.2 — 2026-12-27

Refinement release for sidebar ergonomics, navigation persistence, Module Center isolation, Media Library UX, and layered media metadata automation:

- **Compact Enterprise Sidebar**: Reduced primary group row height (`min-height: 36px`) and submenu row height (`min-height: 31px`) across Admin and Super Admin panels while preserving dark theme, orange active accents, icon alignment, and responsive behavior
- **Route-Aware Navigation State & Persistence**: Server-rendered `data-open-group` and client-side `resolveGroupFromPath()` synchronized on initial load, refresh, HTMX swaps (`htmx:afterSettle`, `htmx:pushedIntoHistory`), and browser back/forward (`popstate`) so active groups (such as Module Center on `/modules` and `/modules/*`) remain expanded reliably
- **Module Center & Media Configuration Isolation**: Moved Media Optimization, Compression, Upload Limits, and Metadata Automation settings into `Module Center → Media Optimization & Conversion` (`/modules/media` + `POST /modules/media/policy`) with explicit links to Storage Management (`/modules/storage`) and Media Library (`/media`)
- **Dedicated Operational Media Library**: Removed system-level storage backend configuration links/badges from `/media`; added image dimensions display, uploader/timestamp info, description field, decorative image toggle, `Alt text needs review` flag, and explicit `Regenerate Metadata` action (`POST /media/:fileId/regenerate-metadata`)
- **Layered Media Metadata Automation**: Pure-Node image dimension parser (PNG/JPEG/GIF/WebP/SVG), human-readable title cleanup, contextual alt-text inference, optional opt-in Vision AI endpoint (with encrypted API key), and review flagging when alt text cannot be reliably inferred

## 1.1.1 — 2026-12-27

Hotfix release resolving `spawn tar ENOENT` in restricted OLSPanel/Node.js environments:

- **Pure-Node Archive Extraction**: Replaced external `tar` CLI invocation in `GitReleaseService` with `extractTarGzSecure()` (`tar-stream` + `node:zlib`), removing any runtime dependency on `tar` or `git` executables when using GitHub HTTPS PAT updates
- **Security & Resource Guards**: Enforced path traversal, absolute path, backslash/null-byte, symlink, hardlink, file-count, extracted-size, and decompression-bomb ratio limits during tarball extraction
- **Diagnostics, Progress & Pre-bundled `node_modules`**: Added streaming download byte progress, actionable `downloadError` reporting for extraction failures, automatic cleanup of temporary `.tar.gz` archives and partial release directories on failure, and `npm ci` skip when a release already bundles validated `node_modules/`
- **Recovery for Existing `v1.0.0` Servers**: Because `v1.0.0` still calls `spawn('tar')`, existing `v1.0.0` installations on hosts without `tar` on `PATH` can upgrade once by either:
  1. Extracting `BasketHunt-CMS-v1.1.1-linux-x64.zip` over the application directory (excluding `private/` and `.env`) and restarting Node.js / PM2, or
  2. Running `git fetch origin production && git reset --hard origin/production && npm ci --omit=dev` (preserving `.env` and `private/`) and restarting Node.js / PM2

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
