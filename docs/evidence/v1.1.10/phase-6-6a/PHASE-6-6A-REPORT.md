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

## 5. Acceptance Matrix (Tasks 1–7)

| Task | Scope | Status | Evidence / Notes |
|---|---|---|---|
| **Task 1** | Automatic vault provisioning | **VERIFIED (SQLite / Local)** | `src/core/app-factory.ts` invokes `vault.migrateToDedicatedVaultKey(paths.configDir)` automatically on both fresh install and installed startup (when `BH_VAULT_KEY` is unset and key source is `session_secret`). Tested via `AUD-03 (Lifecycle)`: `vault.key` created with `0600`, persists across restart, never silently replaced on malformed key. |
| **Task 2** | Existing-installation vault migration | **VERIFIED (Local)** | Legacy `sessionSecret`-encrypted records migrate cleanly, remain decryptable across `sessionSecret` rotation and restart, are idempotent on repeat runs, and roll back / refuse overwrite on wrong or malformed keys (`AUD-03` tests). |
| **Task 3** | Interruption & recovery safety | **PARTIALLY VERIFIED** | Transactional round-trip verification before commit and rollback on failure are verified in `crypto-vault.ts` and existing backup/recovery regression suites; no real production live-server kill test was run (local-only constraint). |
| **Task 4** | Complete release signature enforcement | **VERIFIED (Local / Git)** | `src/updater/git-release-service.ts` (`downloadAndStageUpdate`) verifies `RELEASE-SIGNATURE.sig` (`BUILD-INFO.json`, compatible with live `v1.1.9` `92c313a`) **and** `RELEASE-CHECKSUMS.sha256` + `RELEASE-CHECKSUMS.sig` full-tree SHA-256 integrity, rejecting tampered, symlinked, or unexpected unsigned files (`AUD-01 (Runtime)`). |
| **Task 5** | Signed manual update ZIP | **VERIFIED (Local Tooling)** | `tools/sign-production-release.mjs` signs and verifies trees using isolated temporary test keys (never repo-internal, no dev-key substitution, version kept at `1.1.9`). |
| **Task 6** | Production key management & separation | **EXTERNALLY BLOCKED (Owner Action)** | One-time owner-controlled setup documented in Sections 2–4; real production Ed25519 key generation and `v1.1.9` trust registration must be performed by the owner before pushing any signed release. |
| **Task 7** | Regression suite | **VERIFIED (SQLite) · EXTERNALLY BLOCKED (MariaDB 10.11 / MySQL 8.0)** | `npm run lint` (0 errors), `npm run build` (PASS), `npm test`: **`109` total · `99` pass · `0` fail · `10` skipped** (`TEST_MARIADB_URL` / `TEST_MYSQL_URL` unset in this environment). |

## 6. Automated Regression Results

- `npm run lint` (`tsc --noEmit`): **PASS** (exit `0`)
- `npm run build` (`tsc -p tsconfig.build.json && node tools/copy-assets.mjs`): **PASS** (exit `0`)
- `tests/phase6-6a-signing-and-vault.test.ts`: **`4/4` PASS** (`1.23s`)
- Full `npm test` (`tsx --test tests/*.test.ts`): **`109` total · `99` pass · `0` fail · `10` skipped** (`20.8s`)
