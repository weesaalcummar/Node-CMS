import { z } from 'zod';
import semver from 'semver';
import { PACKAGE_FORMAT_VERSION, PRODUCT_ID } from '../core/constants.js';

export const manifestSchema = z.object({
  formatVersion: z.number().int().min(1).max(PACKAGE_FORMAT_VERSION).default(1),
  product: z.string().trim().min(1),
  packageType: z.enum(['core-update', 'security-patch', 'bootstrap-update']).default('core-update'),
  version: z.string().trim().refine((v) => semver.valid(v) !== null, 'Invalid semantic target version'),
  minimumVersion: z.string().trim().refine((v) => semver.valid(v) !== null, 'Invalid minimumVersion'),
  maximumVersion: z.string().trim().refine((v) => semver.valid(v) !== null, 'Invalid maximumVersion'),
  minimumNodeVersion: z.string().trim().refine((v) => semver.valid(semver.coerce(v)?.version || '') !== null, 'Invalid minimumNodeVersion'),
  supportedDrivers: z.array(z.enum(['mariadb', 'sqlite'])).min(1).default(['mariadb', 'sqlite']),
  requiresBackup: z.boolean().default(true),
  requiresRestart: z.boolean().default(true),
  hasMigrations: z.boolean().default(false),
  releaseDate: z.string().trim().min(4).max(32),
  description: z.string().trim().min(1).max(500),
  checksumsSha256: z.string().trim().regex(/^[a-f0-9]{64}$/, 'checksumsSha256 must be a lowercase 64-char SHA-256 hex digest'),
  migrationsSha256: z.string().trim().regex(/^[a-f0-9]{64}$/).optional(),
  dashboardHighlights: z.array(z.string().max(160)).max(10).optional(),
  rollbackSupported: z.boolean().default(true),
});

export type UpdateManifest = z.infer<typeof manifestSchema>;

export const checksumsSchema = z.object({
  algorithm: z.literal('sha256'),
  files: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
});

export type ChecksumsFile = z.infer<typeof checksumsSchema>;

export interface CompatibilityResult {
  compatible: boolean;
  reasons: string[];
  warnings: string[];
}

export function evaluateManifestCompatibility(params: {
  manifest: UpdateManifest;
  currentVersion: string;
  nodeVersion: string;
  dbDriver: 'mariadb' | 'sqlite';
  allowSameVersionReinstall?: boolean;
}): CompatibilityResult {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const { manifest, currentVersion, nodeVersion, dbDriver } = params;

  if (manifest.product !== PRODUCT_ID) {
    reasons.push(`Product mismatch: expected "${PRODUCT_ID}", package declares "${manifest.product}".`);
  }

  if (manifest.formatVersion > PACKAGE_FORMAT_VERSION) {
    reasons.push(`Unsupported package format version ${manifest.formatVersion} (supported: ${PACKAGE_FORMAT_VERSION}).`);
  }

  if (!semver.valid(currentVersion)) {
    reasons.push(`Current CMS version "${currentVersion}" is not valid semver.`);
  } else {
    if (semver.lt(manifest.version, currentVersion)) {
      reasons.push(`Version downgrade blocked: package ${manifest.version} is older than installed ${currentVersion}.`);
    } else if (semver.eq(manifest.version, currentVersion) && !params.allowSameVersionReinstall) {
      reasons.push(`Duplicate update: version ${manifest.version} is already installed.`);
    }

    if (semver.lt(currentVersion, manifest.minimumVersion)) {
      reasons.push(
        `Current version ${currentVersion} is below required minimum ${manifest.minimumVersion}.`
      );
    }
    if (semver.gt(currentVersion, manifest.maximumVersion)) {
      reasons.push(
        `Current version ${currentVersion} exceeds maximum supported source version ${manifest.maximumVersion}.`
      );
    }
  }

  const currentNode = semver.coerce(nodeVersion)?.version;
  const minNode = semver.coerce(manifest.minimumNodeVersion)?.version;
  if (currentNode && minNode && semver.lt(currentNode, minNode)) {
    reasons.push(`Node.js ${nodeVersion} is below package minimum ${manifest.minimumNodeVersion}.`);
  }

  if (!manifest.supportedDrivers.includes(dbDriver)) {
    reasons.push(`Database driver "${dbDriver}" is not supported by this package.`);
  }

  if (!manifest.requiresBackup) {
    warnings.push('Package declares requiresBackup=false; BasketHunt policy still enforces a backup before activation.');
  }

  if (manifest.packageType === 'bootstrap-update') {
    warnings.push('Package includes bootstrap changes. Review release notes carefully before activation.');
  }

  return {
    compatible: reasons.length === 0,
    reasons,
    warnings,
  };
}
