# Security Architecture

Key safeguards implemented in BasketHunt Enterprise CMS v1.0.0:

- **Secrets & config confinement:** Private configuration (`app.json`) written atomically with `0600` permissions inside `shared/config/` (or `private/config/`). No hardcoded admin credentials or signing keys.
- **Installer protection:** Direct browser installation enforces CSRF and same-origin validation, exclusive concurrent install locking, existing-table conflict refusal, MariaDB-only selection in production, and permanent automatic disabling after completion. Initial installation should be performed with restricted deployment access.
- **Authentication & sessions:** Passwords hashed using Node.js `crypto.scrypt` with random per-user salt and `timingSafeEqual`. Server-side sessions store only the SHA-256 hash of the cookie token. Cookies are `HttpOnly` with adaptive `SameSite` (`Lax` by default; `SameSite=None; Secure; Partitioned` for HTTPS iframe previews). Sessions rotate on login and revoke cleanly on logout/password change.
- **Rate limiting & audit:** Database-backed sliding-window lockout after 5 failed attempts in 15 minutes per email or IP. Authentication, settings, backup, update, and rollback events are recorded in `audit_logs`.
- **CSRF & origin checks:** All state-changing routes validate CSRF tokens in constant time and verify same-origin `Origin` headers.
- **XSS & SQL injection prevention:** Nunjucks autoescaping enabled globally. All queries use parameterized statements and strict SQL identifier validation.
- **Update package hardening:** Streaming `yauzl` validation blocks traversal, absolute paths, symlinks, ZIP bombs, duplicate entries, and protected paths. Detached Ed25519 signature verification runs before trusting any file. Production mode rejects development signing keys.
- **Reauthentication:** Sensitive update activation and rollback actions require confirming the current Super Admin password.
- **HTTP exposure & headers:** Helmet CSP compatible with HTMX/Alpine.js, HSTS in production, `Cache-Control: no-store` on dynamic HTML, explicit blocklist preventing HTTP access to `private/`, `shared/`, `src/`, `.env`, `package.json`, and `current-release.json`, and safe error responses without production stack traces.
- **Log redaction:** Recursive secret redaction masks passwords, tokens, cookies, and private key blocks in logs and audit metadata.
