# Architecture

BasketHunt Enterprise CMS is structured as a modular monolith in TypeScript (strict) running on Node.js 22+ with Fastify and server-side rendered Nunjucks templates.

## Directory Separation (Code vs Persistent Data)

```
app-root/
├── app.cjs                  # Stable CommonJS entry point for OLS / Node hosts
├── bootstrap/
│   └── supervisor.mjs       # Release supervisor, crash detector, auto-rollback
├── releases/                # Replaceable versioned application releases (1.0.0/, 1.0.1/)
├── shared/ (or private/)    # Persistent runtime data NEVER overwritten by updates
│   ├── config/              # app.json (mode 0600)
│   ├── storage/             # Persistent uploads / local SQLite file (when selected)
│   ├── logs/                # Redacted JSON structured logs & bootstrap.log
│   ├── backups/             # Verified backup ZIP archives (private, never exposed)
│   ├── updates/             # Temporarily staged verified update ZIPs & metadata
│   ├── temporary/           # Upload streaming scratch directory
│   ├── migrations/          # Applied declarative migration copies
│   └── update-state/        # update.lock, migration.lock, maintenance.json, restart.request
└── current-release.json     # Atomic release pointer (activeVersion / previousVersion)
```

## Core Layers (`src/`)

- `core/` — Constants, path confinement, logger with secret redaction, release pointer manager, Fastify factory
- `config/` — Atomic configuration store & CSPRNG setup token management
- `database/` — `DatabaseAdapter` abstraction with `MariaDbAdapter` (`mysql2/promise`) and `SqliteAdapter` (`node:sqlite`), quote-aware SQL splitter, lock-protected migration engine
- `auth/` — `scrypt` password hashing, hashed server-side DB sessions, sliding-window rate limiter, auth/profile routes
- `installer/` — System requirement checker, transactional installation service, 7-step browser wizard
- `dashboard/` — `/health`, Dashboard overview, Essential Settings, diagnostics
- `updater/` — Manifest/checksum Zod schemas, Ed25519 signature verifier, hardened streaming `yauzl` extractor, pure-Node backup/restore service, persistent multi-stage update engine
- `middleware/` — CSRF/origin/cookie helpers, maintenance mode gate, auth guards
- `services/` — Audit log writer

## Extension Boundaries for Future Phases

Phase 1 intentionally excludes Plugins, Themes, Tenants, OIDC, RBAC, Analytics, Media Conversion, Search, Communication, and full REST/Webhook platforms. Future capabilities will be introduced strictly through signed update ZIP packages matching `UPDATE-PACKAGE-SPEC.md`.

## PHP CMS Reference Report

Neighboring PHP installations (`cms.baskethunt.com`, `devcms.baskethunt.com`, `accounts.baskethunt.com`, `cloud.baskethunt.com`) were not present in this environment. No PHP source files, CSS, templates, or runtime dependencies were copied or required.
