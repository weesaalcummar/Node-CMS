# BasketHunt Enterprise CMS — Standalone Single-File Bootstrap Installer

- **Deliverable:** `artifacts/bootstrap/app.cjs` (`33,428 bytes`, zero npm dependencies)
- **Checksum:** `artifacts/bootstrap/app.cjs.sha256`
- **Template Source:** `tools/bootstrap-installer/template.cjs`
- **Build Tool:** `tools/build-bootstrap-installer.mjs`
- **Regression Suite:** `tests/bootstrap-installer.test.ts`
- **Built-in Node.js Modules Only:** `node:crypto`, `node:fs`, `node:http`, `node:https`, `node:os`, `node:path`, `node:url`, `node:zlib`

> **Default Artifact Note:** The checked-in `artifacts/bootstrap/app.cjs` is built **without** a production signing public key (`publicKeyConfigured: false`). It fails closed and refuses to install any release until rebuilt by the release owner with the approved production Ed25519 public key.

## 1. Customer Installation Instructions (Zero Terminal / Zero npm)

1. Upload **only** the signed release `app.cjs` file to your empty hosting application directory.
2. In OpenLiteSpeed / OLSPanel, select `app.cjs` as the Node.js startup file (Node.js 24 or 26).
3. Start or restart the individual Node.js application.
4. Open your domain in a browser. A lightweight branded progress page displays live setup stages:
   - Checking server compatibility
   - Connecting to BasketHunt distribution
   - Downloading CMS
   - Verifying package integrity
   - Preparing application files
   - Initializing CMS
   - Installation ready → automatic redirect to `/install`
5. Complete the browser-based CMS installation wizard.

No SSH/terminal access, `npm install`, `npm run build`, manual ZIP extraction, Git, PM2, or Docker is required.

## 2. Owner Build & Distribution Command

Once the production Ed25519 keypair has been generated **outside the repository** via `tools/sign-production-release.mjs keygen`:

```bash
node tools/build-bootstrap-installer.mjs \
  --pub ~/.baskethunt-release-keys/release-signing.pub.pem \
  --manifest-url https://releases.baskethunt.com/cms/stable/release-manifest.json \
  --allowed-origins https://releases.baskethunt.com,https://github.com,https://objects.githubusercontent.com
```

The builder automatically enforces:
- Rejects any private key material.
- Rejects any embedded GitHub PAT (`github_pat_` / `ghp_`).
- Rejects any non-builtin `require()`.
- Writes `artifacts/bootstrap/app.cjs` and `artifacts/bootstrap/app.cjs.sha256`.

### Private Distribution Endpoints (Optional)
For private repositories, set the read-only environment variable **`BH_BOOTSTRAP_AUTH_TOKEN`** in the hosting panel. Never embed credentials inside `app.cjs`. Public distribution requires no GitHub account or token.

## 3. Security & Reliability Architecture

- **Signature First:** Verifies the Ed25519 signature (`release-manifest.json.sig`) over exact `release-manifest.json` bytes **before** downloading or extracting the archive.
- **Stable Channel Only:** Rejects non-`stable` manifests and mismatched product identifiers.
- **Origin & Transport Enforcement:** Requires HTTPS and restricts downloads + redirects to `allowedOrigins`.
- **Built-in Safe `tar.gz` Extraction:** Pure Node.js POSIX ustar parser rejects symlinks, hardlinks, devices, FIFOs, absolute paths, `..` traversal, NUL bytes, excessive entry counts, and size-limit overruns.
- **Per-File SHA-256 Verification:** Verifies every extracted file against the signed manifest and rejects unexpected files prior to atomic activation.
- **Atomic Activation:** Moves verified files from `private/bootstrap/extract-*` → `releases/<version>` and atomically writes `private/update-state/active-release.json`.
- **Existing Install Protection:** If `private/config/app.json` or `releases/` exists without valid runtime files, automatic reinstallation is **blocked** with a safe recovery message.
- **Offline Fast Path:** Once installed, every subsequent restart launches the CMS directly with **zero** network access and preserves `log/stderr.log`.
- **Update Center Compatibility:** Subsequent CMS upgrades continue through the existing Update Center (the bootstrap installer is strictly for initial installation and safe recovery).

## 4. Failure & Recovery Guide

| Symptom | Cause | Action |
|---|---|---|
| *"Trusted publisher public key is not configured"* | Default unconfigured `app.cjs` uploaded | Rebuild with `--pub <production-pub.pem>`. |
| *"Release manifest signature verification failed"* | Tampered manifest or untrusted signer | Verify you downloaded the official package. |
| *"Insufficient free disk space"* | Less than `512 MiB` available | Free disk space and restart the Node app. |
| *"Recovery required"* | Existing `app.json` or `releases/` with missing runtime | Restore from backup; automatic reinstall is blocked to protect customer data. |
| *"An installation is already in progress"* | Concurrent startup holding `install.lock` | Wait a moment and refresh; stale locks from dead PIDs are reclaimed automatically. |

## 5. Verification Status

- **Verified locally (Node `v24.24.0`, macOS ARM64):**
  - Fresh single-file install in empty directory (`33,428 bytes`)
  - Live progress page & automatic handoff to `/install`
  - Existing `log/stderr.log` preservation
  - Offline restart without redownloading (`0` requests to distribution server)
  - Invalid Ed25519 signature rejection
  - Corrupted archive SHA-256 rejection
  - Symlink entry rejection
  - Path traversal (`../`) rejection
  - Damaged existing installation protection
- **Pending external verification:**
  - Genuine Node.js 26 runtime test
  - Genuine Ubuntu Linux x64 OpenLiteSpeed / OLSPanel `lsnode.js` deployment test
  - Final production release build with owner-controlled Ed25519 public key
