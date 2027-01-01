# BasketHunt Enterprise CMS v1.1.12 — Phase 4 Release Readiness Checklist

- [x] Official bundled BasketHunt branding (0 external refs)
- [x] `FE-FAV-01` fixed (`favicon_ref` + all 8 PNG sizes `[16, 32, 48, 64, 128, 180, 192, 512]`, `118 KB` SVG → `802 B` 32px PNG)
- [x] `DB-AUDIT-01` fixed (`0013_audit_event_created_index`, `3.361 ms → 0.024 ms` p95 @ 100K rows)
- [x] `UPD-PAGE-01` fixed (`/super-admin/updates` `10.36 ms → 1.24 ms` p95)
- [x] `UPD-SCHED-01` fixed (default rolling 24h interval, atomic PID/TTL lock, 20/20 restart persistence)
- [x] `ASSET-01` fixed (bounded 256-entry metadata cache, direct `/favicon.ico` 200 PNG)
- [x] Cloudflare `data-cfasync="false"` on critical scripts (`views/layouts/base.njk`)
- [x] Application switcher refinements (`58d4588`) verified in Chromium & WebKit across `320px..1920px`
- [x] 20 genuine `node app.cjs` restarts verified (`20/20` unique boot IDs, vault key & `stderr.log` preserved)
- [ ] Phase 4: Push to GitHub, verify full 9-workflow CI (including live MariaDB/MySQL & Linux Firefox), bump version to `1.1.12`, merge PR, publish production & Release.
- [ ] Owner: Apply Cloudflare checklist (restore HSTS `max-age=31536000`, disable Rocket Loader & Web Analytics beacon).
