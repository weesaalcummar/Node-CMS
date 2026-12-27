# BasketHunt Enterprise CMS v1.1.1 — Production Deployment Guide

This `production` branch contains **only** the precompiled application, compiled database migrations, runtime templates/assets, PM2 ecosystem configuration, and production package manifests.

## Requirements
- Ubuntu 24.04 LTS (or Linux x64)
- Node.js 20+ / 22+ / 24 LTS
- MariaDB 10.6+ or MySQL 8.0+
- PM2 + OpenLiteSpeed / OLSPanel reverse proxy

## First-Time Deployment
```bash
git clone --branch production --single-branch <repository-url> baskethunt-cms
cd baskethunt-cms
npm ci --omit=dev
cp .env.example .env
# Edit .env (PORT, HOST=127.0.0.1, TRUST_PROXY=true, APP_URL, COOKIE_SECURE=true)
pm2 start ecosystem.config.cjs --env production
pm2 save
```
Open your domain to complete the 8-step web installer at `/install`.

## Database Migrations
Migrations run automatically on startup when installed, or can be verified manually:
```bash
node dist/src/database/migrate-cli.js
```

## Updating Production
```bash
git pull origin production
npm ci --omit=dev
node dist/src/database/migrate-cli.js
pm2 reload ecosystem.config.cjs --env production
```

## Rollback
```bash
git checkout <previous-production-commit-sha>
npm ci --omit=dev
pm2 reload ecosystem.config.cjs --env production
```
