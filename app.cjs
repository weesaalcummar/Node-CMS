'use strict';

/**
 * BasketHunt Enterprise CMS - Stable Hosting Entry Point (CommonJS)
 *
 * Compatible with OpenLiteSpeed / OLS Panel Node.js App Runner, Passenger,
 * and standard `node app.cjs` execution. Delegates to the ESM bootstrap
 * supervisor which manages release activation, startup health checks,
 * and automatic crash rollback without overwriting the running process files.
 */

const path = require('node:path');
const fs = require('node:fs');

const rootDir = __dirname;
const supervisorPath = path.join(rootDir, 'bootstrap', 'supervisor.mjs');

if (!fs.existsSync(supervisorPath)) {
  console.error('[BasketHunt CMS] Fatal: bootstrap/supervisor.mjs not found.');
  process.exit(1);
}

// Optional minimal .env loader (no shell execution, ignores existing env vars)
const envPath = path.join(rootDir, '.env');
if (fs.existsSync(envPath)) {
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      if (!/^[A-Z0-9_]+$/.test(key) || Object.prototype.hasOwnProperty.call(process.env, key)) {
        continue;
      }
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
  } catch (err) {
    console.warn('[BasketHunt CMS] Warning: could not parse .env file:', err.message);
  }
}

import(supervisorPath).catch((err) => {
  console.error('[BasketHunt CMS] Failed to start bootstrap supervisor:', err);
  process.exit(1);
});
