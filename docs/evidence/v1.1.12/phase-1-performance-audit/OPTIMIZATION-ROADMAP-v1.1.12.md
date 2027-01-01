# BasketHunt Enterprise CMS v1.1.12 — Optimization Roadmap (Phase 2–4)

**Prepared from:** Phase 1 Performance Audit (`PERFORMANCE-AUDIT-v1.1.12.md`)
**Constraint:** No changes implemented in Phase 1. Awaiting approval before Phase 2.

## Top 10 Highest-Impact Optimization Opportunities (Priority Order)

1. **Fix `faviconRef` vs `favicon_ref` mismatch & add `64`/`128` PNG variants** (`FE-FAV-01`)
   - *Layer:* **A. CMS Code**
   - *Files:* `views/layouts/base.njk:9`, `src/enterprise/enterprise-context.ts:379`, `src/enterprise/favicon-service.ts:6`
   - *Impact (Est.):* Eliminates the `133,570 B` raw SVG favicon payload (~99% reduction to `~1.2 KB` PNG) and fixes `type="image/png"` mismatch + `apple-touch-icon` sizing.
   - *Risk:* Low.

2. **Disable Cloudflare Rocket Loader & Web Analytics auto-injection, fix HSTS `max-age=31536000`** (`CF-HSTS-01`, `CF-RL-01`)
   - *Layer:* **C. Cloudflare Configuration**
   - *Impact (Est.):* Eliminates 4 canceled JS requests, 3 CSP-blocked beacon requests, and restores strict HSTS on `nodecms.baskethunt.com`.
   - *Risk:* Low.

3. **Add composite index `(event_type, created_at DESC)` on `audit_logs`** (`DB-AUDIT-01`)
   - *Layer:* **A. CMS Code (Migration 0013)** / **D. Database**
   - *Impact (Est.):* Drops filtered audit log query at 100K rows from **`3.36 ms`** to **`<0.05 ms`** by eliminating `USE TEMP B-TREE FOR ORDER BY`.
   - *Risk:* Low (additive index, backward-compatible).

4. **Lazy-load & cache Update Center metadata on `/super-admin/updates`** (`UPD-PAGE-01`)
   - *Layer:* **A. CMS Code**
   - *Files:* `src/updater/updater-routes.ts:34–55`, `src/core/release-manager.ts`
   - *Impact (Est.):* Cuts `/super-admin/updates` from **`10.36 ms` p95** to **`~1.0–1.5 ms` p95** (~85% reduction) and trims initial HTML payload.
   - *Risk:* Low–Medium (preserve fresh reads after mutating actions).

5. **Replace 5-minute `AutoUpdateScheduler` with persistent configurable 24h schedule** (`UPD-SCHED-01`)
   - *Layer:* **A. CMS Code**
   - *Files:* `src/updater/auto-update-scheduler.ts`
   - *Impact:* Cuts unnecessary GitHub API polling from **288/day → 1/day** (`99.7%` reduction) with persisted `nextCheckAt` and cross-process locking.
   - *Risk:* Low.

6. **Tune `UV_THREADPOOL_SIZE` (e.g. `8–10`) in hosting environment** (`AUTH-02`)
   - *Layer:* **B. OpenLiteSpeed / OLSPanel Configuration**
   - *Impact (Verified in isolated matrix):* Increases concurrent `scrypt` throughput from **`199 rps → 323 rps` (`+62%`)** and cuts concurrency-16 queuing latency in half.
   - *Risk:* Low (monitor RSS: each concurrent `scrypt` allocates `16 MiB`).

7. **Serve `/favicon.ico` directly & add bounded in-memory cache for small immutable `/cms-assets/*` files** (`ASSET-01`)
   - *Layer:* **A. CMS Code**
   - *Files:* `src/core/app-factory.ts:624–645,669`
   - *Impact (Est.):* Eliminates 1 extra `302` RTT on first browser load and removes per-request `fs.statSync()` calls.
   - *Risk:* Low.

8. **Verify HTTP/2 + HTTP/3 & origin keep-alive on OpenLiteSpeed & Cloudflare Tunnel**
   - *Layer:* **B. OpenLiteSpeed** & **C. Cloudflare**
   - *Impact (Est.):* Reduces first-visit TLS/connection overhead (`157–309 ms` observed on `cloudpanel.baskethunt.com`).
   - *Risk:* Low.

9. **Split wide `SessionService.validate()` query for lightweight API routes** (`SESSION-01`)
   - *Layer:* **A. CMS Code**
   - *Files:* `src/auth/session.ts:121–133`
   - *Impact (Est.):* Lower payload and buffer pressure on remote MariaDB connections.
   - *Risk:* Low.

10. **Quantify & accept `scrypt` CPU floor (do NOT weaken hashing)** (`AUTH-01`)
    - *Layer:* **E. Hardware / Cryptographic Limit**
    - *Reality:* `scrypt(N=16384, r=8, p=1)` is `17.7–18.9 ms` even on Apple M5 (`35–80+ ms` on standard cloud vCPUs). Keep full strength; if sub-20 ms login is ever mandated, upgrade single-core CPU hardware rather than reducing work factor.

## Layer Separation Summary

- **A. CMS Code Changes (v1.1.12 Phase 2):** `FE-FAV-01`, `DB-AUDIT-01`, `UPD-PAGE-01`, `UPD-SCHED-01`, `ASSET-01`, `SESSION-01`.
- **B. OpenLiteSpeed / OLSPanel Configuration:** `UV_THREADPOOL_SIZE=8–10`, verify HTTP/2–3, keep-alive timeouts, and Brotli static caching.
- **C. Cloudflare Configuration:** Restore HSTS `max-age=31536000`, disable Rocket Loader & Web Analytics auto-injection, enable HTTP/3, review Tunnel keep-alive.
- **D. Database Configuration:** Verify MariaDB `innodb_buffer_pool_size`, `max_connections` vs `BH_DB_POOL_SIZE=16`, and run disposable MariaDB benchmark in Phase 2.
- **E. Hardware / Network Limitations:** `scrypt` CPU floor (`17.7–18.9 ms` on M5, higher on VPS); Delhi↔Noida internet routing/DNS overhead (`~160–280 ms` TTFB across Cloudflare/LiteSpeed).
