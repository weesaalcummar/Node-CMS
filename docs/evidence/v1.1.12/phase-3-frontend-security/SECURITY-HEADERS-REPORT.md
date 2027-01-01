# BasketHunt Enterprise CMS v1.1.12 — Security Headers Report

## Active Origin Headers (Fastify Helmet)
- **`Strict-Transport-Security`:** `max-age=31536000; includeSubDomains` when `NODE_ENV=production` (`false` in HTTP dev so localhost works).
  - *External override observed:* `nodecms.baskethunt.com` returned `max-age=0; includeSubDomains; preload` via Cloudflare edge, while direct LiteSpeed (`cloudpanel.baskethunt.com`) preserved `max-age=31536000; includeSubDomains`.
- **`Content-Security-Policy`:** `default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'`.
  - *Staged migration note:* Removing `'unsafe-eval'` / `'unsafe-inline'` requires migrating to Alpine.js CSP build + replacing inline preloader script with nonce/hash and auditing dynamic plugin templates. Deferred safely to avoid breaking HTMX/Alpine/plugins.
- **`Referrer-Policy`:** `same-origin`
- **`X-Content-Type-Options`:** `nosniff`
- **`Cross-Origin-Resource-Policy`:** `same-origin` (Helmet default)
- **`Cache-Control`:** `no-store, private` on all dynamic/authenticated HTML; `public, max-age=31536000, immutable` on `/cms-assets/:fingerprint/*`.
- **`Server-Timing`:** Opt-in only (`BH_PERF_TRACE=true`), never emitted on `/login` or `/auth/*`.
