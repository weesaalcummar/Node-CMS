#!/usr/bin/env node
/**
 * Safely migrates an existing BasketHunt CMS installation from `private/`
 * to `shared/` with a full pre-migration archive backup.
 * Never overwrites existing files in `shared/` unless `--force` is passed.
 */

import fs from 'node:fs';
import path from 'node:path';

const appRoot = path.resolve(process.env.BH_APP_ROOT || process.cwd());
const privateDir = path.join(appRoot, 'private');
const sharedDir = path.resolve(process.env.BH_SHARED_ROOT || path.join(appRoot, 'shared'));
const force = process.argv.includes('--force');

if (!fs.existsSync(privateDir)) {
  console.log('[migrate-storage] No legacy private/ directory found. Nothing to migrate.');
  process.exit(0);
}

const backupDir = path.join(appRoot, `private.backup.${Date.now()}`);
fs.cpSync(privateDir, backupDir, { recursive: true });
console.log(`[migrate-storage] Created backup of private/ at ${backupDir}`);

fs.mkdirSync(sharedDir, { recursive: true, mode: 0o750 });

function copyMissing(src, dest) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true, mode: 0o750 });
      copyMissing(s, d);
    } else if (entry.isFile()) {
      if (!fs.existsSync(d) || force) {
        fs.copyFileSync(s, d);
      }
    }
  }
}

copyMissing(privateDir, sharedDir);
console.log(`[migrate-storage] Safely migrated persistent data from ${privateDir} -> ${sharedDir}`);
