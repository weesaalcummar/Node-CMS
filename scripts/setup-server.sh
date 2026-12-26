#!/usr/bin/env bash
set -euo pipefail

# BasketHunt Enterprise CMS - Initial Production Server Setup (Ubuntu 24.04 LTS / OLSPanel)
# Usage: ./scripts/setup-server.sh [/var/www/baskethunt-cms] [app_user]

APP_ROOT="${1:-/var/www/baskethunt-cms}"
APP_USER="${2:-${USER}}"

echo "[setup] Preparing persistent deployment layout at $APP_ROOT (owner: $APP_USER)"

mkdir -p \
  "$APP_ROOT/releases" \
  "$APP_ROOT/log" \
  "$APP_ROOT/shared/config" \
  "$APP_ROOT/shared/storage" \
  "$APP_ROOT/shared/backups" \
  "$APP_ROOT/shared/logs" \
  "$APP_ROOT/shared/cache" \
  "$APP_ROOT/shared/tmp" \
  "$APP_ROOT/shared/temporary" \
  "$APP_ROOT/shared/updates" \
  "$APP_ROOT/shared/migrations" \
  "$APP_ROOT/shared/update-state"

touch "$APP_ROOT/log/stderr.log"
chmod 750 "$APP_ROOT/releases" "$APP_ROOT/log" "$APP_ROOT/shared" "$APP_ROOT"/shared/*
chmod 640 "$APP_ROOT/log/stderr.log"

if [ ! -f "$APP_ROOT/.env" ] && [ -f "$APP_ROOT/.env.example" ]; then
  cp "$APP_ROOT/.env.example" "$APP_ROOT/.env"
  chmod 600 "$APP_ROOT/.env"
  echo "[setup] Created $APP_ROOT/.env from .env.example — configure PORT, APP_URL, and BH_DEPLOY_KEY_PATH before starting PM2."
fi

if [ "$(id -u)" -eq 0 ] && id "$APP_USER" >/dev/null 2>&1; then
  chown -R "$APP_USER":"$APP_USER" "$APP_ROOT/releases" "$APP_ROOT/log" "$APP_ROOT/shared"
  [ -f "$APP_ROOT/.env" ] && chown "$APP_USER":"$APP_USER" "$APP_ROOT/.env"
fi

echo "[setup] Directory layout ready."
