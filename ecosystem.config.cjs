'use strict';

/**
 * BasketHunt Enterprise CMS - PM2 Production Ecosystem Configuration
 *
 * Compatible with Ubuntu 24.04 LTS, OLSPanel, OpenLiteSpeed reverse proxy,
 * and Node.js 20/22/24. Runs as a single-instance fork process to preserve
 * in-process update locks, local cache consistency, and scheduled job safety.
 */
module.exports = {
  apps: [
    {
      name: 'baskethunt-cms',
      script: './app.cjs',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_restarts: 10,
      min_uptime: '10s',
      max_memory_restart: '512M',
      kill_timeout: 10000,
      listen_timeout: 10000,
      shutdown_with_message: false,
      out_file: './log/pm2-out.log',
      error_file: './log/pm2-err.log',
      merge_logs: true,
      time: true,
      env: {
        NODE_ENV: 'development',
        HOST: '127.0.0.1',
        PORT: 3000,
      },
      env_production: {
        NODE_ENV: 'production',
        HOST: process.env.HOST || '127.0.0.1',
        PORT: Number(process.env.PORT || 3000),
        TRUST_PROXY: process.env.TRUST_PROXY || 'true',
      },
    },
  ],
};
