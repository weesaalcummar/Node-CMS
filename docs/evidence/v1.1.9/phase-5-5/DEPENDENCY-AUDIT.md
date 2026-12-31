# Production Dependency Security Audit (Phase 5.5)

Command: `npm audit --omit=dev` (2026-12-31)

- **Critical:** `0`
- **High:** `0`
- **Moderate:** `5` (all transitive — no breaking `npm audit fix --force` applied)

| Package | Advisory | Chain | App Usage & Mitigation |
|---|---|---|---|
| `glob` (`10.4.0 - 15.0.3`) | `GHSA-ph72-6qx5-m2gq` | `@fastify/static → glob` | Serves static CMS assets only; no user-controlled glob ignore patterns. Only fix is breaking downgrade `@fastify/static@7.0.4`. |
| `minimatch` (`7.0.0 - 11.0.7`) | `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4` | `archiver → readdir-glob → minimatch` | Only invoked internally with static release/backup directories; no untrusted patterns. Only fix is breaking downgrade `archiver@7.0.1`. |
