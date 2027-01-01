# Cloudflare & OpenLiteSpeed / OLSPanel Configuration Checklist

## CMS-Controlled (Implemented in v1.1.12)
- `data-cfasync="false"` added before `src` on `htmx.min.js`, `cms.js`, `alpine.min.js`, and the inline preloader script in `views/layouts/base.njk`.
- Direct `200 image/png` `/favicon.ico` response (no `302` redirect).
- Zero external default branding requests (`images.baskethunt.com` removed).
- Strict `Cache-Control: no-store, private` on authenticated/admin HTML and `immutable` on `/cms-assets/:fingerprint/*`.

## Owner-Controlled Cloudflare Dashboard Actions
1. **HSTS:** Set `max-age=31536000` (fix current `max-age=0` override on `nodecms.baskethunt.com`).
2. **Rocket Loader:** Disable globally or add bypass rule for CMS admin hostnames.
3. **Web Analytics:** Disable automatic beacon injection (prevents CSP-blocked requests).
4. **Email Obfuscation:** Disable on CMS admin paths.
5. **Caching Rules:** Cache `/cms-assets/*` aggressively; **bypass cache** on `/login`, `/super-admin/*`, `/admin/*`, `/api/*`, `/context/*`.
6. **Protocol & Compression:** Enable HTTP/3 (QUIC) and Brotli.

## Owner-Controlled OpenLiteSpeed / OLSPanel Actions
1. Set `UV_THREADPOOL_SIZE=6` (4 vCPU) or `12` (8 vCPU) for concurrent `scrypt` throughput.
2. Enable HTTP/2 & HTTP/3 and generous reverse-proxy keep-alive timeouts.
