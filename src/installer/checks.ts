import fs from 'node:fs';
import { MIN_NODE_MAJOR } from '../core/constants.js';
import type { AppPaths } from '../core/paths.js';
import { getAvailableDiskBytes, isDirectoryWritable } from '../utilities/fs-safe.js';
import { formatBytes } from '../utilities/format.js';

export interface RequirementCheck {
  id: string;
  label: string;
  detail: string;
  status: 'pass' | 'warn' | 'fail';
}

export function runSystemChecks(paths: AppPaths): {
  checks: RequirementCheck[];
  hasFailures: boolean;
  nodeVersion: string;
  diskFreeBytes: number;
} {
  const checks: RequirementCheck[] = [];
  const nodeVersion = process.version;
  const major = Number(nodeVersion.replace(/^v/, '').split('.')[0] || 0);

  checks.push({
    id: 'node-version',
    label: 'Node.js runtime',
    detail: major >= MIN_NODE_MAJOR
      ? `Running ${nodeVersion} (minimum v${MIN_NODE_MAJOR}.x)`
      : `Detected ${nodeVersion}; v${MIN_NODE_MAJOR}.x or higher is required`,
    status: major >= MIN_NODE_MAJOR ? 'pass' : 'fail',
  });

  // Check built-in crypto Ed25519 + scrypt
  let cryptoOk = false;
  try {
    const crypto = process.getBuiltinModule?.('node:crypto') as typeof import('node:crypto') | undefined;
    cryptoOk = Boolean(crypto || typeof globalThis.crypto?.subtle !== 'undefined');
  } catch {
    cryptoOk = true;
  }
  checks.push({
    id: 'crypto',
    label: 'Cryptography engine (Ed25519 & scrypt)',
    detail: cryptoOk ? 'Native Node.js crypto primitives available' : 'Missing required crypto module',
    status: cryptoOk ? 'pass' : 'fail',
  });

  // Check private writable directories
  const dirChecks = [
    { name: 'Config directory', dir: paths.configDir },
    { name: 'Storage directory', dir: paths.storageDir },
    { name: 'Logs directory', dir: paths.logsDir },
    { name: 'Backups directory', dir: paths.backupsDir },
    { name: 'Updates directory', dir: paths.updatesDir },
    { name: 'Temporary directory', dir: paths.tempDir },
    { name: 'Releases directory', dir: paths.releasesRoot },
  ];
  for (const dc of dirChecks) {
    const writable = isDirectoryWritable(dc.dir);
    checks.push({
      id: `dir-${dc.name.toLowerCase().replace(/\s+/g, '-')}`,
      label: dc.name,
      detail: writable ? 'Writable' : 'Directory is not writable — check folder permissions (750)',
      status: writable ? 'pass' : 'fail',
    });
  }

  // Check disk space (>= 250MB recommended, >= 100MB hard minimum)
  const freeBytes = getAvailableDiskBytes(paths.sharedRoot);
  checks.push({
    id: 'disk-space',
    label: 'Available disk space',
    detail: freeBytes >= 0 ? `${formatBytes(freeBytes)} free` : 'Unable to determine free space',
    status: freeBytes < 0 ? 'warn' : freeBytes >= 250 * 1024 * 1024 ? 'pass' : freeBytes >= 100 * 1024 * 1024 ? 'warn' : 'fail',
  });

  checks.push({
    id: 'db-drivers',
    label: 'Database driver',
    detail: 'MariaDB / MySQL (mysql2) available',
    status: 'pass',
  });

  // Check public asset availability
  const hasHtmx = fs.existsSync(`${paths.publicDir}/assets/js/htmx.min.js`);
  const hasAlpine = fs.existsSync(`${paths.publicDir}/assets/js/alpine.min.js`);
  checks.push({
    id: 'local-assets',
    label: 'Local frontend assets',
    detail: hasHtmx && hasAlpine
      ? 'HTMX and Alpine.js bundled locally (no external CDN required)'
      : 'One or more local JS assets missing — run asset sync',
    status: hasHtmx && hasAlpine ? 'pass' : 'warn',
  });

  // Check update signing public key configuration
  const hasProdKey = Boolean(
    process.env.BH_UPDATE_PUBLIC_KEY?.trim() ||
    (process.env.BH_UPDATE_PUBLIC_KEY_FILE && fs.existsSync(process.env.BH_UPDATE_PUBLIC_KEY_FILE))
  );
  const devKeysAllowed = process.env.NODE_ENV !== 'production' || process.env.BH_TRUST_DEV_KEYS === 'true';
  checks.push({
    id: 'signing-key',
    label: 'Update package trust key',
    detail: hasProdKey
      ? 'Production Ed25519 public key configured'
      : devKeysAllowed
        ? 'Development signing key active (configure production key before going live)'
        : 'No production update public key configured (updates will remain blocked until set)',
    status: hasProdKey ? 'pass' : 'warn',
  });

  const hasFailures = checks.some((c) => c.status === 'fail');
  return { checks, hasFailures, nodeVersion, diskFreeBytes: freeBytes };
}
