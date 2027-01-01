# Permanent Production Signing & Public Distribution Setup

> **Preparation Only:** No permanent production signing keys or public distribution repositories have been created yet. All commands below are owner-executed one-time setup steps.

## 1. Separate Signing Identities

| Identity | Purpose | Storage | Never Stored In |
|---|---|---|---|
| **CMS Release Signing Key** (`release-signing.priv.pem`) | Signs CMS production trees (`RELEASE-SIGNATURE.sig`, `RELEASE-CHECKSUMS.sig`), manual update ZIPs, and bootstrap `release-manifest.json.sig` | Owner-controlled encrypted offline store (`chmod 0600`), outside all Git repositories | Git repos, customer installs, logs, reports, chat transcripts |
| **Plugin Publisher Signing Key** (`plugin-publisher.priv.pem`) | Signs compiled plugin `.zip` packages | Separate publisher key store (`chmod 0600`) | Same key file as CMS release signing key |

## 2. One-Time Owner Key Provisioning Commands

```bash
# 1. Generate permanent CMS release signing keypair OUTSIDE all Git repositories
node tools/sign-production-release.mjs keygen --out-dir ~/.baskethunt-release-keys

# 2. Restrict permissions & verify fingerprint (safe to share public fingerprint)
chmod 700 ~/.baskethunt-release-keys
chmod 600 ~/.baskethunt-release-keys/release-signing.priv.pem
chmod 644 ~/.baskethunt-release-keys/release-signing.pub.pem
node -e "const fs=require('fs'),c=require('crypto');const p=fs.readFileSync(process.env.HOME+'/.baskethunt-release-keys/release-signing.pub.pem','utf8').trim();console.log('SHA-256:',c.createHash('sha256').update(p).digest('hex'));"
```

### Mandatory Trust Migration for Existing `v1.1.9` Installations
> **Critical:** `v1.1.9` (`92c313a`) fails closed if `RELEASE-SIGNATURE.sig` is present and untrusted.

1. Before pushing the first signed CMS release, add `release-signing.pub.pem` on every existing `v1.1.9` installation via **Update Center → Configure Update Keys** (or set `BH_UPDATE_PUBLIC_KEY`).
2. Confirm the displayed SHA-256 fingerprint matches Step 2 above, then activate.
3. After migration, enable strict enforcement by setting `BH_REQUIRE_GIT_SIGNATURES=true`.

## 3. Local Production Release Signing (No GitHub Actions Required)

```bash
# Build complete zero-install Linux x64 production tree (with dependency safeguard)
node tools/prepare-production-tree.mjs --out /tmp/bh-prod-release --bundle-deps true

# Sign all files + BUILD-INFO.json + RELEASE-CHECKSUMS.sha256
node tools/sign-production-release.mjs sign \
  --tree /tmp/bh-prod-release \
  --key ~/.baskethunt-release-keys/release-signing.priv.pem

# Verify every single file and both Ed25519 signatures before publishing
node tools/sign-production-release.mjs verify \
  --tree /tmp/bh-prod-release \
  --pub ~/.baskethunt-release-keys/release-signing.pub.pem
```

## 4. Recommended Public Distribution Repository Structure

Keep the development repository (`weesaalcummar/Node-CMS`) **independent** from the public distribution endpoint:

```text
releases.baskethunt.com/cms/stable/   (or public release repo / CDN)
├── release-manifest.json             # Signed metadata: version, channel='stable', archiveUrl, archiveSha256, files[]
├── release-manifest.json.sig         # Base64 Ed25519 signature over exact release-manifest.json bytes
├── baskethunt-cms-1.1.10-linux-x64.tar.gz
├── baskethunt-cms-1.1.10-linux-x64.zip
├── app.cjs                           # Single-file bootstrap installer (embedded public key ONLY)
└── app.cjs.sha256                    # Integrity checksum for customer download verification
```

Customers need **no GitHub account, no PAT, no `npm install`, no Git, and no SSH terminal**:
1. Download `app.cjs`
2. Upload it to the empty application root
3. Select Node.js 24 or 26
4. Set `app.cjs` as startup file
5. Start/restart the Node.js application
6. Complete the browser installation wizard at `/install`

## 5. Final Production Bootstrap Installer Build Command

```bash
node tools/build-bootstrap-installer.mjs \
  --pub ~/.baskethunt-release-keys/release-signing.pub.pem \
  --manifest-url https://releases.baskethunt.com/cms/stable/release-manifest.json \
  --allowed-origins https://releases.baskethunt.com,https://github.com,https://objects.githubusercontent.com
```

## 6. Backup & Future Key Rotation

- Store an offline encrypted copy of `release-signing.priv.pem` in two physically separate locations (e.g., encrypted password manager + offline hardware backup).
- To rotate keys without breaking existing installations:
  1. Generate a new Ed25519 keypair outside all repos.
  2. Add the **new** public key alongside the existing active key in Update Center (**both** active during transition).
  3. Publish signed releases with the new key and rebuild `app.cjs` with the new public key.
  4. Revoke the old key only after active installations have updated.
