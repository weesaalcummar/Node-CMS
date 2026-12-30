# PW-06, PW-26, and PW-40 Genuine Workflow Corrections (Phase 5.3A)

Script: `tests/e2e/self-hosted-installation/pw-corrections.mjs`

1. **PW-06 — Genuine Supervisor-Backed Application Restart**
   - Boots the extracted `app.cjs` (with `bootstrap/supervisor.mjs`).
   - Triggers restart through the actual administration UI (`form[action="/super-admin/plugins/restart"]`).
   - Waits for the supervisor to reload the Fastify instance **without** calling `restartServer(false)`.
   - Verifies new `bootInstanceId` / reset uptime, supervisor PID stability, health recovery (`/livez`), and persisted organization data.
2. **PW-26 — Genuine Incompatible CMS Update Prevention**
   - Registers an ephemeral Ed25519 publisher key via `/super-admin/plugins/publishers/add`.
   - Verifies live compatibility UI in `/updates`.
   - Submits an activation request to `POST /updates/git/activate` without override and confirms server-side rejection.
   - Verifies the running CMS remains healthy.
3. **PW-40 — Genuine Signed Failed Upgrade Recovery**
   - Generates three validly Ed25519-signed plugin packages (`v1.0.0`, failing `v1.0.1`, clean `v1.0.1`) using ephemeral keys.
   - Verifies cryptographic signatures on all three packages before exercising the Plugin Center upload route.
   - Confirms the CMS stays healthy and no operation locks remain stuck.
