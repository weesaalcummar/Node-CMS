# Zero-Install Verification (Phase 5.3A)

Both independent distribution artifacts are generated once by `tests/e2e/self-hosted-installation/build-artifacts.mjs` and verified without running `npm install`, `npm ci`, `npm run build`, `npx`, or TypeScript compilation inside the extracted customer directory:

- **Artifact A — Production Branch Git Archive** (`Node-CMS-production-v1.1.8.zip`):
  - Built via `node tools/prepare-production-tree.mjs --bundle-deps`
  - Committed into an isolated temporary Git repository with `git add -f log/stderr.log node_modules`
  - Verified with `git ls-tree -l HEAD log/stderr.log` (0 bytes) and `git ls-tree -r --name-only HEAD node_modules`
  - Archived with `git archive --format=zip --prefix=Node-CMS-production/` (simulates GitHub branch ZIP download)
- **Artifact B — Official Fresh Installation ZIP** (`BasketHunt-CMS-v1.1.8-linux-x64.zip`):
  - Built via `npm run release:build`
  - Includes compiled `dist/`, migrations, views, public assets, bundled Linux x64 production `node_modules/`, empty `private/*` dirs, and 0-byte `log/stderr.log`
  - Accompanied by `.sha256` checksum and `release-manifest.json`

CI workflow `.github/workflows/self-hosted-installation.yml` downloads these **exact** prebuilt artifacts into isolated validation jobs and executes all 31 customer installation steps, 20 failure tests, 20 distribution tests, and 3 PW corrections.
