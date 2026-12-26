# BasketHunt Enterprise CMS — Production Server Setup & Automated Update Guide

Target: Ubuntu 24.04 LTS · OLSPanel · OpenLiteSpeed · Node.js 24 · PM2 · MariaDB 10.6+ / MySQL 8.0+

## 1. Directory Layout (`/var/www/baskethunt-cms/`)
- `app.cjs`, `bootstrap/`, `ecosystem.config.cjs`, `.env`, `current-release.json`
- `releases/<releaseId>/` — immutable staged & active releases (`dist/`, `node_modules/`, `BUILD-INFO.json`)
- `shared/` — persistent `config/`, `storage/`, `backups/`, `logs/`, `cache/`, `migrations/`, `update-state/`

## 2. Dedicated Read-Only GitHub Deploy Key
```bash
sudo -u baskethunt ssh-keygen -t ed25519 -f /home/baskethunt/.ssh/baskethunt_deploy -N "" -C "baskethunt-deploy"
cat /home/baskethunt/.ssh/baskethunt_deploy.pub
# Add this public key in GitHub -> Repository Settings -> Deploy keys (read-only, do NOT check Allow write access).
```
Set in `/var/www/baskethunt-cms/.env`:
```env
BH_DEPLOY_KEY_PATH=/home/baskethunt/.ssh/baskethunt_deploy
BH_GIT_REMOTE_URL=git@github.com:weesaalcummar/Node-CMS.git
BH_GIT_PRODUCTION_BRANCH=production
```

## 3. Initial Server Installation
```bash
git clone --branch production --single-branch git@github.com:weesaalcummar/Node-CMS.git /var/www/baskethunt-cms
cd /var/www/baskethunt-cms
./scripts/setup-server.sh /var/www/baskethunt-cms baskethunt
npm ci --omit=dev
# Configure .env (PORT=3000, HOST=127.0.0.1, TRUST_PROXY=true, APP_URL=https://your-domain, COOKIE_SECURE=true)
pm2 start ecosystem.config.cjs --env production
pm2 save
pm2 startup
```
Point OpenLiteSpeed reverse proxy / external app to `http://127.0.0.1:3000`.

## 4. Enable 5-Minute Automatic Staging Timer (Never Auto-Activates)
```bash
sudo cp deploy/systemd/baskethunt-updater.service /etc/systemd/system/
sudo cp deploy/systemd/baskethunt-updater.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now baskethunt-updater.timer
```

## 5. Manual Release Activation, Rollback & CLI (`bhcms`)
```bash
./scripts/bhcms status
./scripts/bhcms check
./scripts/bhcms download
./scripts/bhcms activate
./scripts/bhcms restart
./scripts/bhcms rollback
./scripts/bhcms logs
```

## 6. Migrating Legacy `private/` Installations
```bash
node scripts/migrate-private-to-shared.mjs
```
