# Release Readiness & Remaining Tasks (v1.1.9 Target)

## Release Recommendation
**CONDITIONALLY READY** — ready for staging validation on the target Ubuntu / OLSPanel / OpenLiteSpeed / Node.js 26 / MariaDB 10.11 server before bumping the CMS version to `1.1.9` and publishing.

## Remaining External Verification & Deferred Items
1. **Live OpenLiteSpeed / OLSPanel Restart Verification (EXTERNAL):** Confirm application-specific restart via `app.cjs` and `lsnode.js` on the staging server does not affect unrelated hosted applications (use `docs/evidence/v1.1.9/phase-4d/OLSPANEL-VERIFICATION-CHECKLIST.md`).
2. **Production Release Signing Key (EXTERNAL):** Confirm `BH_RELEASE_SIGNING_KEY` secret is configured in GitHub Actions before publishing signed `v1.1.9` release artifacts.
3. **3 Moderate Production Dependency Advisories (LOW/MED):** Reviewed via `npm audit --omit=dev`; `0 critical`, `0 high`. Plan periodic minor updates during maintenance.
4. **OS-Level Plugin Sandboxing (DEFERRED WITH JUSTIFICATION):** In-process JS execution is **not** a security sandbox. Keep execution strictly restricted to trusted, Ed25519-signed publishers.
5. **Version Bump to `1.1.9` (HOLD):** Keep version at `1.1.8` until PR stack review and staging validation are approved.
