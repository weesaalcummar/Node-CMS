# Phase 5.5D — Production Dependency Audit

## Summary (Before vs After)

| Scope | Before (Commit `609b1c3`) | After (Phase 5.5D) |
| --- | ---: | ---: |
| Critical (Production) | 0 | **0** |
| High (Production) | 0 | **0** |
| Moderate (Production) | 5 | **0** |
| Low / Info (Production) | 0 | **0** |
| Total (All: Prod + Dev) | 5 moderate | **0** |

## Previously Reported Five Moderate Production Advisories

1. **`glob` (`14.0.9` → `15.0.20` via `overrides`)**
   - **Dependency chain**: `@fastify/static@11.0.0` → `glob@^14.0.0`
   - **Advisories**: `GHSA-ph72-6qx5-m2gq`, `GHSA-w4g8-mp59-hhc3`
   - **Severity**: Moderate
   - **Vulnerable range**: `9.2.0 - 15.0.13`
   - **Remediation**: Targeted npm `overrides` pin to `glob@15.0.20`. Upstream `@fastify/static@11.0.0` calls `glob('**/**', { cwd, absolute, follow, nodir, dot, ignore })`, which remains compatible. Verified via `npm run build`, `npm run lint`, and full test suite.
   - **Why not `npm audit fix --force`**: Would force a breaking downgrade to `@fastify/static@7.0.4`.

2. **`@fastify/static` (`11.0.0`)**
   - **Dependency chain**: Direct production dependency
   - **Remediation**: Resolved transitively by overriding `glob` to `15.0.20`. Kept on `@fastify/static@11.0.0` (Fastify v5 compatible).

3. **`minimatch` (`10.2.6` → `11.0.31` via `overrides`)**
   - **Dependency chain**: `archiver@8.0.0` → `readdir-glob@3.0.1` → `minimatch@^10.2.2`
   - **Advisories**: `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4`
   - **Severity**: Moderate
   - **Vulnerable range**: `7.0.0 - 11.0.7`
   - **Remediation**: Targeted npm `overrides` pin to `minimatch@11.0.31`. Deduplicated across `glob` and `readdir-glob` (removed 3 duplicate packages). Verified via `archiver` ZIP packaging, plugin packaging, and updater tests.
   - **Why not `npm audit fix --force`**: Would force a breaking downgrade to `archiver@7.0.1`.

4. **`readdir-glob` (`3.0.1`)**
   - **Dependency chain**: `archiver@8.0.0` → `readdir-glob@^3.0.0`
   - **Remediation**: Resolved transitively by overriding `minimatch` to `11.0.31`. Kept on `readdir-glob@3.0.1` (matching `archiver@8.0.0`'s declared range).

5. **`archiver` (`8.0.0`)**
   - **Dependency chain**: Direct production dependency
   - **Remediation**: Resolved transitively by overriding `minimatch` to `11.0.31`.

## Additional Compatible Upgrade

- **`nunjucks`**: `^3.2.4` → `^3.2.5` (compatible patch upgrade).

## Outdated Packages Left Unchanged (Major / Non-Security)

- `@google/genai` (`2.32.0` → latest `3.12.0`, devDependency, major)
- `@types/express` (`4.17.25` → latest `5.0.6`, devDependency, major)
- `@types/node` (`22.20.8` → latest `26.6.12`, devDependency, major)
- `dotenv` (`17.4.2` → latest `18.0.10`, major)
- `express` (`4.22.3` → latest `5.3.0`, devDependency, major)
- `lucide-react` (`0.546.0` → latest `1.98.0`, devDependency, major)
- `tsx` (`4.23.16` → `4.23.18`, devDependency, patch)

## Machine-Readable SBOM

- Generated via `npm sbom --omit=dev --sbom-format=cyclonedx` at [DEPENDENCY-SBOM.json](./DEPENDENCY-SBOM.json).

## Shared-File Integration Note for Phase 5.5C

Only `package.json` (`nunjucks` patch + `overrides` for `glob` and `minimatch`) and `package-lock.json` were modified for dependency remediation. Reconcile lockfile changes via standard `npm install` after merging Phase 5.5C.
