# Changelog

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
