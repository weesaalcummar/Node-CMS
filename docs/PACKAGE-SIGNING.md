# Package Signing Guide

BasketHunt Enterprise CMS verifies update packages using detached **Ed25519** signatures via Node.js built-in `node:crypto`.

## Production Key Separation

- **Private signing key:** Generated and stored strictly offline on BasketHunt's release workstation or HSM/CI vault. **Never** copy it to any web server, commit it to Git, or include it inside a release ZIP.
- **Public verification key:** Deployed to production via `BH_UPDATE_PUBLIC_KEY_FILE` (or `BH_UPDATE_PUBLIC_KEY` or `trusted-keys/production.pub.pem`).
- **Development keys:** Stored in `tools/dev-keys/` and used only in automated tests and local previews. When `NODE_ENV=production` (and `BH_TRUST_DEV_KEYS` is not `true`), development keys are strictly rejected.

## Commands

```bash
# 1. Generate a production Ed25519 key pair (run offline)
npm run update:keygen -- --out ./offline-keys --name production

# 2. Build and sign a release package
npm run update:build -- \
  --version 1.1.0 \
  --min 1.0.0 \
  --max 1.0.9 \
  --release-dir ./dist-bundle \
  --migrations-dir ./migs \
  --changelog ./CHANGELOG.md \
  --key ./offline-keys/production.priv.pem \
  --out ./artifacts/baskethunt-cms-1.1.0.zip

# 3. Validate the built ZIP independently
npm run update:validate -- \
  --zip ./artifacts/baskethunt-cms-1.1.0.zip \
  --pub ./offline-keys/production.pub.pem
```
