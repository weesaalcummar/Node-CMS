# Phase 5.5D — Defensive Security Configuration Report

## Defect Found and Hardened

- **Explicit `/log` and `/logs` path blocking**: Added `'/log'` and `'/logs'` to `blockedPrefixes` in `src/core/app-factory.ts` so HTTP requests probing `/log/stderr.log`, `/log/cms.log`, or `/logs/*` are immediately rejected with `404` in the `onRequest` hook before session lookup or route dispatch (defense-in-depth).

## Automated Regression Coverage

New test suite: `tests/phase5-5d-security-regression.test.ts` (2/2 passing locally, wired into CI on Node.js 24 & 26).

| Control | Status | Verification |
| --- | --- | --- |
| Trusted proxy configuration (`TRUST_PROXY`) | VERIFIED | Unit tests for `loopback`, `false`, `0`, `true`, IP lists, hop counts |
| Secure cookies (`HttpOnly`, `SameSite`, `Secure`, `Partitioned`) | VERIFIED | Unit tests for HTTP, HTTPS via `X-Forwarded-Proto`, cross-site iframe |
| Signed CSRF tokens & timing-safe comparison | VERIFIED | Unit tests for generation, validation, wrong secret, malformed token |
| Same-origin enforcement (`Origin: null`, `Sec-Fetch-Site: cross-site`) | VERIFIED | Unit tests blocking spoofed & sandboxed origins |
| Log secret redaction (`redactSecrets`, `CmsLogger`) | VERIFIED | Verified passwords, tokens, cookies, db_pass, PEM private keys redacted on disk |
| Content Security Policy & security headers | VERIFIED | HTTP check on `/login` (`default-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `nosniff`, `same-origin`, `noindex, nofollow`, `no-store, private`) |
| Private config, source & log HTTP access denial | VERIFIED | 13 sensitive paths including `/private/config/app.json`, `/log/stderr.log`, `/.env`, `/.git/config`, `/app.cjs`, `/package.json`, `/migrations/0001_initial_schema.ts` return `404` |
| Super Admin authorization | VERIFIED | Unauthenticated → `401`, `tenant_admin` → `403` on `/super-admin/updates` |
| Session lifecycle & password reauthentication freshness | VERIFIED | Create, validate, `isReauthFresh`, `markReauthVerified`, revoke |
| Login rate limiter lockout & success reset | VERIFIED | Lockout after `LOGIN_MAX_ATTEMPTS`, reset on successful login |
| Audit history recording & retrieval | VERIFIED | `ctx.audit.log()` and `ctx.audit.listRecent()` |
| Existing plugin hardening, Safe Mode & signed publisher tests | VERIFIED | `tests/v119-phase4c-hardening.test.ts` & `tests/v119-phase4d-completion.test.ts` pass |
| Production error handling (no stack traces in `NODE_ENV=production`) | VERIFIED | Code reviewed in `src/core/app-factory.ts` |
