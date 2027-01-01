# Hosting & Infrastructure Tuning Recommendations (OpenLiteSpeed / Cloudflare / MariaDB)

1. **Cloudflare (`nodecms.baskethunt.com`):**
   - Restore HSTS to `max-age=31536000; includeSubDomains` (currently overridden to `max-age=0`).
   - Disable **Rocket Loader** and **Web Analytics** auto-injection to eliminate canceled JS requests and CSP violations.
   - Enable **HTTP/3 (QUIC)** and review Cloudflare Tunnel keep-alive settings.
2. **OpenLiteSpeed / OLSPanel:**
   - Set `UV_THREADPOOL_SIZE=6` on 4 vCPU hosts (or `12` on 8 vCPU hosts) for higher concurrent `scrypt` throughput (`+55.7%` to `+76.6%` measured in isolated matrix).
   - Confirm HTTP/2 & HTTP/3 and generous keep-alive timeouts are enabled on the reverse proxy.
3. **MariaDB / MySQL:**
   - Match `max_connections` comfortably above `BH_DB_POOL_SIZE` (default `16`) × worker count.
   - Size `innodb_buffer_pool_size` to fit hot indexes (`audit_logs`, `sessions`, `login_attempts`).
