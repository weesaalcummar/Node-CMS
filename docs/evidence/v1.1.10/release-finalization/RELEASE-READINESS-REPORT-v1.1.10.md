# BasketHunt Enterprise CMS `v1.1.10` — Final Publication Readiness Report

- **Worktree:** `/Users/vishal/Desktop/BasketHunt Websites/Node-CMS-Phase5-6`
- **Branch:** `feat/v1.1.9-phase5-6-final-integration` (local only — NOT pushed)
- **Authoritative Version:** **`1.1.10`** (`package.json`, `package-lock.json`, `src/core/constants.ts`, `docs/releases/1.1.10.json`, bootstrap `User-Agent`, compiled `dist/`)
- **Distribution Strategy:** Existing private GitHub repository **`weesaalcummar/Node-CMS`** (`production` branch) with read-only GitHub PAT authentication (no second repo, no Central CMS, no Marketplace).

## 1. Completed Finalization Work

1. **Authoritative `v1.1.10` Version Bump (Local):**
   - `package.json` → `1.1.10`
   - `package-lock.json` (`version` & `packages[""].version`) → `1.1.10`
   - `src/core/constants.ts` (`CMS_VERSION`) → `'1.1.10'`
   - `docs/releases/1.1.10.json` → full release metadata & notes
   - `tests/v119-phase5-readiness.test.ts` → updated hardcoded `'1.1.9'` to dynamic `CMS_VERSION`
   - `tests/v119-version-sync.test.ts` → enforces single-source sync across all authoritative files.

2. **Private GitHub Distribution & Single-File Bootstrap Installer (`artifacts/bootstrap/app.cjs`):**
   - Size: **`34,267 bytes`** (`sha256: 74d5beb5347162b58f6697cc5ae4f843af14d0ca0f5b7ed4fba98d7ba8c01ece`)
   - Built-in Node.js modules only: `node:crypto`, `node:fs`, `node:http`, `node:https`, `node:os`, `node:path`, `node:url`, `node:zlib`
   - Supports read-only GitHub PAT securely via:
     1. Hosting environment variable `BH_BOOTSTRAP_AUTH_TOKEN` (or `GITHUB_TOKEN`)
     2. Protected file `private/config/bootstrap-auth.json` (`githubToken` / `authToken` / `token`)
   - **Never embeds** any shared GitHub PAT or private signing key.
   - **Cross-origin redirect safety:** Automatically strips `Authorization` headers on cross-origin redirects (required for private GitHub release asset redirects to `objects.githubusercontent.com`).
   - Pre-configured default allowlist: `https://api.github.com`, `https://github.com`, `https://objects.githubusercontent.com`.
   - Customer workflow:
     1. Upload `app.cjs`
     2. Select Node.js 24 or 26
     3. Set `BH_BOOTSTRAP_AUTH_TOKEN` (read-only PAT) in hosting environment settings (or `private/config/bootstrap-auth.json`)
     4. Restart the application
     5. Complete browser installation wizard at `/install`

3. **Validation Artifacts Built & Verified (Ephemeral Test Key — Deleted After Verification):**
   - Production tree (`--bundle-deps=true`): **`4,775` files** · **`4,772` signed checksums** · **`0` symlinks** · **`0`-byte `log/stderr.log`** · **`0` private keys**
   - `BasketHunt-CMS-v1.1.10-linux-x64.zip`: **`18,239,240 bytes`** (`sha256: 6c1792a724dd9d04ab1b0a71a84cd42ca120df5d3ac15fc2f5532ea33064592e`)
   - `BasketHunt-CMS-v1.1.10-update.zip`: **`18,333,695 bytes`** (`sha256: 2f2e268f284d3d9b806ca593617df7dc5b832629108b86babb104ab5c4f86564`)
   - `npm audit --omit=dev`: **`0` vulnerabilities**

## 2. Open Pull Requests Inventory (Read-Only Snapshot)

All 11 open stacked PRs in `weesaalcummar/Node-CMS`:
- `#20` `feat/v1.1.9-phase5-6-final-integration` (**authoritative target — contains all Phases 2–6.6 + `v1.1.10` prep**)
- `#19` `feat/v1.1.9-phase5-5d-security-performance`
- `#18` `feat/v1.1.9-phase5-5c-streaming-backups`
- `#17` `feat/v1.1.9-phase5-5-enterprise-optimization`
- `#16` `feat/v1.1.9-phase5-4-update-recovery`
- `#15` `feat/v1.1.9-phase5-3-self-hosted-installation`
- `#14` `feat/v1.1.9-phase5-2-production-distribution`
- `#13` `feat/v1.1.9-phase5-1-playwright-suite`
- `#12` `feat/v1.1.9-phase5-enterprise-readiness`
- `#11` `feat/v1.1.9-phase4d-plugin-completion`
- `#10` `feat/v1.1.9-phase4c-plugin-hardening`

## 3. Recommended GitHub Publication Procedure (Owner-Authorized Steps)

> **Do NOT execute until the owner explicitly approves pushing, signing, and publishing.**

1. **One-time production signing key setup (outside all Git repos):**
   ```bash
   node tools/sign-production-release.mjs keygen --out-dir ~/.baskethunt-release-keys
   chmod 700 ~/.baskethunt-release-keys
   chmod 600 ~/.baskethunt-release-keys/release-signing.priv.pem
   ```
2. **Trust migration on existing `v1.1.9` installations *before* pushing a signed release:**
   - Open **Update Center → Configure Update Keys** on every live `v1.1.9` CMS and add `~/.baskethunt-release-keys/release-signing.pub.pem`.
3. **Sync local `feat/v1.1.9-phase5-6-final-integration` branch to GitHub:**
   ```bash
   git push origin feat/v1.1.9-phase5-6-final-integration
   ```
4. **Consolidate PRs & update `main`:**
   - Mark PR `#20` ready, merge into `main` (preserving history; do NOT force-push), then close superseded stacked Draft PRs `#10–#19` with a reference to the merged PR `#20` commit.
5. **Build, sign & verify the final Linux x64 `production` tree locally:**
   ```bash
   SRC_SHA=$(git rev-parse main)
   node tools/prepare-production-tree.mjs --out /tmp/bh-prod-v1.1.10 --source-sha "$SRC_SHA" --bundle-deps=true
   node tools/sign-production-release.mjs sign --tree /tmp/bh-prod-v1.1.10 --key ~/.baskethunt-release-keys/release-signing.priv.pem
   node tools/sign-production-release.mjs verify --tree /tmp/bh-prod-v1.1.10 --pub ~/.baskethunt-release-keys/release-signing.pub.pem
   ```
6. **Publish to `origin/production` using the updater-compatible commit subject:**
   ```text
   chore(production): publish v1.1.10 from <40-character-source-SHA>
   ```
   *(Preserves existing `origin/production` history and rollback to `92c313a`.)*
7. **Build final distributable `app.cjs` with the permanent production public key:**
   ```bash
   node tools/build-bootstrap-installer.mjs \
     --pub ~/.baskethunt-release-keys/release-signing.pub.pem \
     --manifest-url https://api.github.com/repos/weesaalcummar/Node-CMS/releases/latest \
     --allowed-origins https://api.github.com,https://github.com,https://objects.githubusercontent.com
   ```

## 4. Remaining External Verification Before Production Cutover
- Linux x64 runtime test (`sharp` image processing, `MariaDB 10.11`, `MySQL 8.0`, Node.js 26, OpenLiteSpeed/OLSPanel `lsnode.js`).
- Firefox browser test & physical iPhone Safari visual check.
- Owner-generated permanent production Ed25519 keypair & `v1.1.9` trust registration.
