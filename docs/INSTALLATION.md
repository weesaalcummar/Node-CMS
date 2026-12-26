# Installation Guide

Perform initial installation while deployment access is restricted (for example via temporary IP allowlist or private staging access) and complete the wizard promptly. Once installation completes, the installer disables itself automatically.

1. Extract `baskethunt-cms-1.0.0.zip` to your application directory.
2. Install production dependencies:
   ```bash
   npm ci --omit=dev
   ```
3. Configure environment variables (copy `.env.example` to `.env` or set in OLSPanel), including `BH_UPDATE_PUBLIC_KEY_FILE` (or `BH_UPDATE_PUBLIC_KEY`) with your production Ed25519 public key.
4. Start the application with `node app.cjs` (or set `app.cjs` as the startup file in OLSPanel).
5. Open your site URL in a browser to launch the 4-step light-mode installation wizard directly:
   - **Step 1 — System Requirements:** Verifies Node.js runtime, cryptography, writable directories, disk space, and local assets. Click **Continue**.
   - **Step 2 — Database Configuration:** Enter MariaDB/MySQL host, port, database name, username, password, table prefix, and optional TLS under *Advanced connection options*. Click **Test Connection**, then **Continue**.
   - **Step 3 — Website & Super Admin:** Enter website name, auto-detected website URL, timezone, language, Super Admin name, email, and password (10+ characters, upper/lower/digit). Click **Install Now**.
   - **Step 4 — Installation Complete:** Click **Go to Login**. The installer is now permanently disabled.
