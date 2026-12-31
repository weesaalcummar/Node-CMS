# Phase 6.6A — `AUD-01`, `AUD-02`, and `AUD-03` Remediation Report

- **Worktree:** `/Users/vishal/Desktop/BasketHunt Websites/Node-CMS-Phase5-6`
- **Branch:** `feat/v1.1.9-phase5-6-final-integration` (local only — NOT pushed)
- **CMS Version:** `1.1.9` (unchanged)
- **Starting Commit:** `c28043139287fed9864c447915c8de52be4c745b`

## 1. Findings Closed

| ID | Status | Changes Implemented |
|---|---|---|
| **AUD-01** | **VERIFIED (Local Tooling)** | Added `tools/sign-production-release.mjs` (`keygen`, `sign`, `verify`). Refuses generating private keys inside the Git repo (`0600` mode). Generates `RELEASE-CHECKSUMS.sha256` (zero symlinks enforced), `RELEASE-SIGNATURE.sig` (exact Ed25519 base64 format over `BUILD-INFO.json` verified by live `v1.1.9` `92c313a` updater), and `RELEASE-CHECKSUMS.sig`. |
| **AUD-02** | **VERIFIED (Policy & Docs)** | Confirmed `plugin-runtime.ts`, `plugin-package-service.ts`, and `plugin-hardening.ts` enforce Ed25519 active publisher checks on upload and every startup, reject unsigned/untrusted/revoked packages, and quarantine failures. `docs/PLUGIN-SDK.md` explicitly states in-process execution is **not** a sandbox (first-party trusted plugins only). Zero SDK contract changes. |
| **AUD-03** | **VERIFIED** | Upgraded `src/enterprise/crypto-vault.ts` with `resolveVaultKeyInfo()` (`BH_VAULT_KEY` → `<configDir>/vault.key` `0600` → legacy `sessionSecret`), `provisionDedicatedVaultKey()`, and transactional `migrateToDedicatedVaultKey()` (round-trip verifies every row before commit; rolls back cleanly on failure; never overwrites or regenerates over malformed `vault.key`). Wired `paths.configDir` in `src/core/app-factory.ts` and unified `src/enterprise/media-metadata.ts` to reuse `ctx.vault`. |

## 2. Existing `v1.1.9` Trust-Migration Procedure (Owner Actions Required)

> **CRITICAL:** Do **NOT** push a release containing `RELEASE-SIGNATURE.sig` before existing installations trust the public key — `v1.1.9` (`git-release-service.js:842`) fails closed whenever `RELEASE-SIGNATURE.sig` is present and untrusted.

1. **Generate production keypair outside the repository:**
   `node tools/sign-production-release.mjs keygen --out-dir ~/.baskethunt-release-keys`
2. **Add `release-signing.pub.pem` to every existing `v1.1.9` installation:**
   Go to **Update Center → Configure Update Keys** (or set `BH_UPDATE_PUBLIC_KEY` env var) and activate the public key **before** publishing the first signed release.
3. **Sign future production trees locally (or set `BH_RELEASE_SIGNING_KEY` in GitHub Secrets):**
   `node tools/sign-production-release.mjs sign --tree <prod-tree> --key ~/.baskethunt-release-keys/release-signing.priv.pem`
   `node tools/sign-production-release.mjs verify --tree <prod-tree> --pub ~/.baskethunt-release-keys/release-signing.pub.pem`
4. **Enable strict enforcement after migration:** set `BH_REQUIRE_GIT_SIGNATURES=true` on production.

## 3. Vault Key Backup & Independent Rotation Procedure

- Back up `private/config/vault.key` (`0600`) separately from database dumps (or use `BH_VAULT_KEY` env var).
- Once migrated via `vault.migrateToDedicatedVaultKey(configDir)`, rotating `sessionSecret` invalidates sessions **without** affecting encrypted vault records.
- Never delete or overwrite `vault.key` while ciphertext depends on it; malformed keys fail closed explicitly.

## 4. Key Separation

| Key | Purpose | Storage |
|---|---|---|
| CMS release signing key | Signs CMS updates (`RELEASE-SIGNATURE.sig`, `RELEASE-CHECKSUMS.sig`) | Owner offline / GitHub Secret `BH_RELEASE_SIGNING_KEY` (never in customer installs) |
| Plugin publisher signing key | Signs compiled plugin ZIPs | Publisher repo secret; public key in `trusted_plugin_publishers` |
| Vault encryption key | Encrypts `secrets_vault` | `BH_VAULT_KEY` or `private/config/vault.key` (`0600`) |
| Backup encryption key | Encrypts `BHE2` backup archives | Installation backup key file (never in repo) |
| Session secret | Signs/derives session cookies & legacy fallback | `private/config/app.json` |

## 5. Automated Regression Results

- `npm run lint` / `npm run build`: **PASS** (exit `0`)
- `tests/phase6-6a-signing-and-vault.test.ts`: **`2/2` PASS** (key outside repo, sign/verify, `verifyManifestSignature` compat, wrong key rejection, tamper detection, vault migration, `sessionSecret` rotation preservation, idempotency, `BH_VAULT_KEY` override, malformed key rejection)
- Full `npm test`: see commit message / final response summary for exact counts.
