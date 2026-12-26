# Testing & Verification Report

## Automated Test Suites (`npm test`)

Executed via Node.js native test runner + `tsx`:

- `tests/unit.test.ts` — SQL parser (quotes/comments/custom delimiters), path confinement, secret redaction, `scrypt` hashing/complexity, Ed25519 sign/verify, archive path allowlist/traversal/protected-file blocking, semver compatibility checks.
- `tests/installer-auth.test.ts` — First-run redirect, CSP headers, blocked private path probing, setup token rejection & acceptance, CSRF enforcement, permanent installer lock, login/logout, `HttpOnly` cookie flag, real dashboard rendering, XSS escaping via settings, session revocation, rate limiting (429 lockout).
- `tests/updater.test.ts` — Full `1.0.0 -> 1.0.1 -> rollback 1.0.0 -> reinstall 1.0.1` lifecycle verifying migration creation, admin account preservation, custom setting preservation, backup restoration, and duplicate-update blocking; plus negative tests for corrupt ZIP, traversal/allowlist path, protected `.env` replacement, rogue/unsigned signature, wrong product ID, simulated backup failure, broken migration auto-rollback, simulated health-check failure auto-rollback, unauthorized upload, and production rejection of development keys.

## Scope Limitations Honored

- No MariaDB/MySQL daemon is installed in this sandbox environment, so live automated integration tests executed against the built-in Node.js `node:sqlite` adapter; `MariaDbAdapter` (`mysql2/promise`) should be verified against a real disposable MariaDB 10.6+/MySQL 8.0+ database before live production launch.
- No Playwright browser binary was pre-installed in this container; HTTP-level end-to-end tests (`app.inject`) were executed instead. Visual inspection across desktop/tablet/mobile should be performed in the live preview browser.
