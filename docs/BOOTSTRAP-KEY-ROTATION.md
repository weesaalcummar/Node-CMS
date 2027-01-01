# Bootstrap Installer Ed25519 Key Rotation & Recovery

- **Secret name:** `BH_BOOTSTRAP_SIGNING_KEY` (GitHub Actions repository secret — private key never leaves CI or appears in the repository).
- **Active public key ID:** `b347a3fb2b502c2c` (`config/bootstrap-signing.pub.pem`, metadata in `config/bootstrap-signing-keys.json`).
- **Separation of concerns:** Bootstrap signing is independent from production Git update signing (`BH_RELEASE_SIGNING_KEY`), so existing `v1.1.12` installations remain 100% compatible.

## Rotation Procedure
1. Generate a new Ed25519 keypair outside all Git repositories (`openssl genpkey -algorithm ED25519 ...`).
2. Add the new public key entry to `config/bootstrap-signing-keys.json` (mark the old key `retired`, new key `active`).
3. Update `config/bootstrap-signing.pub.pem`.
4. Update GitHub Actions Secret `BH_BOOTSTRAP_SIGNING_KEY` with the new private key.
5. Delete the temporary local private key file.
6. Cut the next stable release so CI signs `bootstrap-manifest.json` and embeds the new public key in `app.cjs`.
