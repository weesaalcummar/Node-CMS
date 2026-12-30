# Signature Verification Hardening (Phase 5.4)

`.github/workflows/deploy-production.yml` no longer checks only for the presence of `signature.json`.

It now derives the Ed25519 public key from `BH_RELEASE_SIGNING_KEY` and executes the **same verifier** used by the customer Update Center:

```bash
openssl pkey -in /tmp/ci-release.priv.pem -pubout -out /tmp/ci-release.pub.pem
npm run update:release -- --key /tmp/ci-release.priv.pem
UPDATE_ZIP=$(ls artifacts/updates/BasketHunt-CMS-*-update.zip | head -n 1)
npm run update:validate -- --zip "$UPDATE_ZIP" --pub /tmp/ci-release.pub.pem
```

This cryptographically verifies `manifest.json`, detached `manifest.sig` (Ed25519), `checksums.json` binding, and every packaged file's SHA-256 digest before publication proceeds.
