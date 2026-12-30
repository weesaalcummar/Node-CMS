import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { z } from 'zod';
import type { AppPaths } from '../core/paths.js';
import { CMS_VERSION } from '../core/constants.js';
import type { DatabaseAdapter } from '../database/types.js';
import { formatFingerprint, parseAndValidateEd25519PublicKey } from '../updater/crypto.js';
import { extractAndValidateZip } from '../updater/zip-validator.js';
import { atomicWriteJson, readJsonIfExists, removeDirectorySafe, resolveConfinedPath } from '../utilities/fs-safe.js';

export const PluginManifestSchema = z.object({
  schemaVersion: z.literal('1.0'),
  pluginId: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/, 'pluginId must be lowercase alphanumeric/hyphens (3-64 chars)'),
  name: z.string().min(2).max(80),
  version: z.string().refine((v) => Boolean(semver.valid(v)), 'version must be valid SemVer'),
  publisherId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'publisherId must be lowercase alphanumeric/hyphens'),
  description: z.string().min(5).max(500),
  entryPoint: z.string().regex(/^dist\/[a-zA-Z0-9._/-]+\.js$/, 'entryPoint must be a compiled JS file under dist/'),
  minCmsVersion: z.string().refine((v) => Boolean(semver.valid(v)), 'minCmsVersion must be valid SemVer').default('1.0.0'),
  maxCmsVersion: z.string().refine((v) => Boolean(semver.valid(v)), 'maxCmsVersion must be valid SemVer').optional(),
  nodeVersion: z.string().min(1).max(32).default('>=20.0.0'),
  permissions: z
    .array(z.string().regex(/^[a-z][a-z0-9_-]*:[a-z][a-z0-9_:-]*$/))
    .max(50)
    .default([])
    .refine(
      (perms) => perms.every((p) => !p.startsWith('platform:')),
      'Plugins may not declare reserved platform:* permissions'
    ),
  dependencies: z.record(z.string(), z.string()).default({}),
  tenantScope: z.enum(['single', 'multi', 'both']).default('both'),
  requiresRestart: z.boolean().default(true),
  menus: z
    .array(
      z.object({
        label: z.string().min(1).max(48),
        path: z.string().regex(/^\/app\/[a-z0-9-]+(?:\/[a-z0-9._/-]*)?$/),
        scope: z.enum(['super_admin', 'tenant_admin', 'both']).default('tenant_admin'),
      })
    )
    .max(10)
    .default([]),
});

export type CompiledPluginManifest = z.infer<typeof PluginManifestSchema>;

export interface PluginSignatureEnvelope {
  algorithm: 'ed25519';
  publisherId: string;
  keyId: string;
  signedAt: string;
  signatureBase64: string;
}

export interface PluginCurrentPointer {
  pluginId: string;
  activeVersion: string;
  previousVersion: string | null;
  publisherId: string;
  keyId: string;
  activatedAt: string;
  status: 'installed' | 'inactive' | 'pending_restart' | 'active' | 'failed' | 'disabled';
  updatedBy: string;
}

export interface TrustedPluginPublisher {
  publisher_id: string;
  display_name: string;
  key_id: string;
  public_key_pem: string;
  fingerprint: string;
  status: string;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
  revoked_reason: string | null;
}

export interface PluginStoragePaths {
  root: string;
  installedDir: string;
  stagingDir: string;
  backupsDir: string;
  logsDir: string;
}

export function getPluginStoragePaths(paths: AppPaths): PluginStoragePaths {
  const root = path.join(paths.sharedRoot, 'plugins');
  return {
    root,
    installedDir: path.join(root, 'installed'),
    stagingDir: path.join(root, 'staging'),
    backupsDir: path.join(root, 'backups'),
    logsDir: path.join(root, 'logs'),
  };
}

export function ensurePluginStorageDirs(storage: PluginStoragePaths): void {
  for (const d of [storage.root, storage.installedDir, storage.stagingDir, storage.backupsDir, storage.logsDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o750 });
  }
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function collectFilesRecursive(dir: string, base = dir, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, base, out);
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

export class PluginPackageService {
  private readonly paths: AppPaths;
  private readonly storage: PluginStoragePaths;
  private readonly getDb: () => DatabaseAdapter;

  constructor(paths: AppPaths, getDb: () => DatabaseAdapter) {
    this.paths = paths;
    this.storage = getPluginStoragePaths(paths);
    this.getDb = getDb;
  }

  public getStoragePaths(): PluginStoragePaths {
    return this.storage;
  }

  // ---- Trusted Publisher Management (Separate from CMS Core Release Trust) ----

  public async trustPublisher(params: {
    publisherId: string;
    displayName: string;
    publicKeyPem: string;
    actorEmail: string;
  }): Promise<TrustedPluginPublisher> {
    const publisherId = params.publisherId.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(publisherId)) {
      throw new Error('Invalid publisherId format.');
    }
    const parsed = parseAndValidateEd25519PublicKey(params.publicKeyPem);
    const keyId = `pub_${parsed.fingerprintSha256.slice(0, 12)}`;
    const now = new Date().toISOString();
    const db = this.getDb();
    const fp = formatFingerprint(parsed.fingerprintSha256);

    await db.query(
      `INSERT INTO ${db.table('trusted_plugin_publishers')}
        (publisher_id, display_name, key_id, public_key_pem, fingerprint, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
      [publisherId, params.displayName.trim(), keyId, parsed.canonicalPem, fp, params.actorEmail, now]
    );
    return {
      publisher_id: publisherId,
      display_name: params.displayName.trim(),
      key_id: keyId,
      public_key_pem: parsed.canonicalPem,
      fingerprint: fp,
      status: 'active',
      created_by: params.actorEmail,
      created_at: now,
      revoked_at: null,
      revoked_reason: null,
    };
  }

  public async revokePublisher(keyId: string, reason: string, actorEmail: string): Promise<boolean> {
    const db = this.getDb();
    const now = new Date().toISOString();
    const res = await db.query(
      `UPDATE ${db.table('trusted_plugin_publishers')}
          SET status = 'revoked', revoked_at = ?, revoked_reason = ?
        WHERE key_id = ? AND status = 'active'`,
      [now, reason.trim().slice(0, 255) || `Revoked by ${actorEmail}`, keyId]
    );
    return Number(res.affectedRows || 0) === 1;
  }

  public async listPublishers(): Promise<TrustedPluginPublisher[]> {
    const db = this.getDb();
    const res = await db.query<TrustedPluginPublisher>(
      `SELECT publisher_id, display_name, key_id, public_key_pem, fingerprint, status, created_by, created_at, revoked_at, revoked_reason
         FROM ${db.table('trusted_plugin_publishers')}
        ORDER BY id DESC LIMIT 100`
    );
    return res.rows;
  }

  // ---- Signed Compiled ZIP Inspection & Verification (Fail Closed) ----

  public async verifyAndStageZip(zipPath: string): Promise<{
    stagedId: string;
    stagedDir: string;
    manifest: CompiledPluginManifest;
    publisherId: string;
    keyId: string;
    fileCount: number;
  }> {
    ensurePluginStorageDirs(this.storage);
    const stagedId = `plg_stg_${crypto.randomBytes(8).toString('hex')}`;
    const stagedDir = resolveConfinedPath(this.storage.stagingDir, stagedId);
    fs.mkdirSync(stagedDir, { recursive: true, mode: 0o750 });

    try {
      await extractAndValidateZip(zipPath, stagedDir, {
        allowedTopLevel: new Set([
          'plugin.json',
          'checksums.json',
          'signature.json',
          'dist',
          'views',
          'assets',
          'migrations',
          'translations',
          'README.md',
          'CHANGELOG.md',
        ]),
      });

      const manifestPath = path.join(stagedDir, 'plugin.json');
      const checksumsPath = path.join(stagedDir, 'checksums.json');
      const signaturePath = path.join(stagedDir, 'signature.json');
      if (!fs.existsSync(manifestPath)) throw new Error('Plugin package is missing plugin.json.');
      if (!fs.existsSync(checksumsPath)) throw new Error('Plugin package is missing checksums.json.');
      if (!fs.existsSync(signaturePath)) throw new Error('Plugin package is missing signature.json (unsigned packages are rejected).');

      const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const manifestParsed = PluginManifestSchema.safeParse(rawManifest);
      if (!manifestParsed.success) {
        throw new Error(`Invalid plugin.json: ${manifestParsed.error.issues[0]?.message || 'schema error'}`);
      }
      const manifest = manifestParsed.data;

      // Verify CMS & Node.js compatibility
      if (semver.lt(CMS_VERSION, manifest.minCmsVersion)) {
        throw new Error(`Plugin requires CMS >= v${manifest.minCmsVersion} (running v${CMS_VERSION}).`);
      }
      if (manifest.maxCmsVersion && semver.gt(CMS_VERSION, manifest.maxCmsVersion)) {
        throw new Error(`Plugin supports CMS <= v${manifest.maxCmsVersion} (running v${CMS_VERSION}).`);
      }
      if (!semver.satisfies(process.version, manifest.nodeVersion)) {
        throw new Error(`Plugin requires Node.js ${manifest.nodeVersion} (running ${process.version}).`);
      }

      // Verify compiled entry point exists inside staged dir
      const entryPath = resolveConfinedPath(stagedDir, manifest.entryPoint);
      if (!fs.existsSync(entryPath)) {
        throw new Error(`Compiled plugin entry point "${manifest.entryPoint}" is missing.`);
      }

      // Verify Ed25519 signature against trusted_plugin_publishers (strictly fail closed)
      const sigEnv = JSON.parse(fs.readFileSync(signaturePath, 'utf8')) as PluginSignatureEnvelope;
      if (sigEnv.algorithm !== 'ed25519' || !sigEnv.keyId || !sigEnv.signatureBase64) {
        throw new Error('Malformed signature.json envelope.');
      }
      if (sigEnv.publisherId !== manifest.publisherId) {
        throw new Error('Signature publisherId does not match plugin.json publisherId.');
      }
      const db = this.getDb();
      const pubRes = await db.query<TrustedPluginPublisher>(
        `SELECT * FROM ${db.table('trusted_plugin_publishers')} WHERE key_id = ? AND publisher_id = ? AND status = 'active' LIMIT 1`,
        [sigEnv.keyId, sigEnv.publisherId]
      );
      const publisher = pubRes.rows[0];
      if (!publisher) {
        throw new Error(`Untrusted or revoked plugin publisher key (${sigEnv.publisherId} / ${sigEnv.keyId}).`);
      }

      const checksumsBuf = fs.readFileSync(checksumsPath);
      const isSigValid = crypto.verify(
        null,
        checksumsBuf,
        publisher.public_key_pem,
        Buffer.from(sigEnv.signatureBase64, 'base64')
      );
      if (!isSigValid) {
        throw new Error('Ed25519 signature verification failed for plugin checksums.json.');
      }

      // Verify per-file SHA-256 checksums for every file except signature.json and checksums.json
      const checksumMap = JSON.parse(checksumsBuf.toString('utf8')) as Record<string, string>;
      const actualFiles = collectFilesRecursive(stagedDir).filter(
        (f) => f !== 'signature.json' && f !== 'checksums.json'
      );
      for (const rel of actualFiles) {
        const expected = checksumMap[rel];
        if (!expected) {
          throw new Error(`Unlisted file in plugin archive not covered by checksums.json: ${rel}`);
        }
        const actual = sha256File(path.join(stagedDir, rel));
        if (actual !== expected) {
          throw new Error(`SHA-256 checksum mismatch for file: ${rel}`);
        }
      }
      for (const listed of Object.keys(checksumMap)) {
        if (!actualFiles.includes(listed)) {
          throw new Error(`File listed in checksums.json is missing from package: ${listed}`);
        }
      }

      return {
        stagedId,
        stagedDir,
        manifest,
        publisherId: sigEnv.publisherId,
        keyId: sigEnv.keyId,
        fileCount: actualFiles.length,
      };
    } catch (err) {
      removeDirectorySafe(stagedDir, this.storage.stagingDir);
      throw err;
    }
  }

  private async logHistory(entry: {
    pluginId: string;
    action: string;
    fromVersion?: string | null;
    toVersion?: string | null;
    publisherId?: string | null;
    keyId?: string | null;
    status: string;
    summary: string;
    actorEmail: string;
  }): Promise<void> {
    const db = this.getDb();
    await db.query(
      `INSERT INTO ${db.table('plugin_install_history')}
        (plugin_id, action, from_version, to_version, publisher_id, key_id, status, summary, actor_email, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.pluginId,
        entry.action,
        entry.fromVersion ?? null,
        entry.toVersion ?? null,
        entry.publisherId ?? null,
        entry.keyId ?? null,
        entry.status,
        entry.summary.slice(0, 500),
        entry.actorEmail,
        new Date().toISOString(),
      ]
    );
  }

  public getPluginPointer(pluginId: string): PluginCurrentPointer | null {
    const ptrFile = path.join(resolveConfinedPath(this.storage.installedDir, pluginId), 'current.json');
    return readJsonIfExists<PluginCurrentPointer>(ptrFile);
  }

  public async installStagedPackage(params: {
    stagedId: string;
    actorEmail: string;
  }): Promise<{ pointer: PluginCurrentPointer; action: 'install' | 'update' }> {
    const stagedDir = resolveConfinedPath(this.storage.stagingDir, params.stagedId);
    const manifestPath = path.join(stagedDir, 'plugin.json');
    const sigPath = path.join(stagedDir, 'signature.json');
    if (!fs.existsSync(manifestPath) || !fs.existsSync(sigPath)) {
      throw new Error('Staged plugin package not found or expired.');
    }
    const manifest = PluginManifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
    const sig = JSON.parse(fs.readFileSync(sigPath, 'utf8')) as PluginSignatureEnvelope;

    const pluginRoot = resolveConfinedPath(this.storage.installedDir, manifest.pluginId);
    const releasesDir = path.join(pluginRoot, 'releases');
    const targetReleaseDir = resolveConfinedPath(releasesDir, manifest.version);
    fs.mkdirSync(releasesDir, { recursive: true, mode: 0o750 });

    const existingPtr = this.getPluginPointer(manifest.pluginId);
    const action: 'install' | 'update' = existingPtr ? 'update' : 'install';

    if (fs.existsSync(targetReleaseDir)) {
      removeDirectorySafe(targetReleaseDir, releasesDir);
    }
    fs.cpSync(stagedDir, targetReleaseDir, { recursive: true });
    removeDirectorySafe(stagedDir, this.storage.stagingDir);

    const ptr: PluginCurrentPointer = {
      pluginId: manifest.pluginId,
      activeVersion: manifest.version,
      previousVersion: existingPtr?.activeVersion && existingPtr.activeVersion !== manifest.version
        ? existingPtr.activeVersion
        : existingPtr?.previousVersion ?? null,
      publisherId: sig.publisherId,
      keyId: sig.keyId,
      activatedAt: new Date().toISOString(),
      status: manifest.requiresRestart ? 'pending_restart' : 'installed',
      updatedBy: params.actorEmail,
    };
    atomicWriteJson(path.join(pluginRoot, 'current.json'), ptr, 0o640);

    await this.logHistory({
      pluginId: manifest.pluginId,
      action,
      fromVersion: existingPtr?.activeVersion ?? null,
      toVersion: manifest.version,
      publisherId: sig.publisherId,
      keyId: sig.keyId,
      status: 'succeeded',
      summary: `${action === 'update' ? 'Updated' : 'Installed'} compiled plugin ${manifest.name} v${manifest.version}`,
      actorEmail: params.actorEmail,
    });

    return { pointer: ptr, action };
  }

  public async setPluginStatus(
    pluginId: string,
    status: PluginCurrentPointer['status'],
    actorEmail: string
  ): Promise<PluginCurrentPointer> {
    const ptr = this.getPluginPointer(pluginId);
    if (!ptr) throw new Error(`Plugin "${pluginId}" is not installed.`);
    const updated: PluginCurrentPointer = { ...ptr, status, activatedAt: new Date().toISOString(), updatedBy: actorEmail };
    atomicWriteJson(path.join(resolveConfinedPath(this.storage.installedDir, pluginId), 'current.json'), updated, 0o640);
    await this.logHistory({
      pluginId,
      action: status === 'active' ? 'activate' : status === 'disabled' ? 'deactivate' : status,
      fromVersion: ptr.activeVersion,
      toVersion: ptr.activeVersion,
      publisherId: ptr.publisherId,
      keyId: ptr.keyId,
      status: 'succeeded',
      summary: `Changed plugin ${pluginId} lifecycle state to ${status}`,
      actorEmail,
    });
    return updated;
  }

  public async rollbackPlugin(pluginId: string, actorEmail: string): Promise<PluginCurrentPointer> {
    const ptr = this.getPluginPointer(pluginId);
    if (!ptr || !ptr.previousVersion) {
      throw new Error(`No previous version available to roll back plugin "${pluginId}".`);
    }
    const pluginRoot = resolveConfinedPath(this.storage.installedDir, pluginId);
    const prevDir = resolveConfinedPath(path.join(pluginRoot, 'releases'), ptr.previousVersion);
    if (!fs.existsSync(prevDir)) {
      throw new Error(`Previous release directory v${ptr.previousVersion} is missing.`);
    }
    const updated: PluginCurrentPointer = {
      ...ptr,
      activeVersion: ptr.previousVersion,
      previousVersion: ptr.activeVersion,
      activatedAt: new Date().toISOString(),
      status: 'active',
      updatedBy: actorEmail,
    };
    atomicWriteJson(path.join(pluginRoot, 'current.json'), updated, 0o640);
    await this.logHistory({
      pluginId,
      action: 'rollback',
      fromVersion: ptr.activeVersion,
      toVersion: ptr.previousVersion,
      publisherId: ptr.publisherId,
      keyId: ptr.keyId,
      status: 'succeeded',
      summary: `Rolled back plugin ${pluginId} from v${ptr.activeVersion} to v${ptr.previousVersion}`,
      actorEmail,
    });
    return updated;
  }

  public async uninstallPlugin(pluginId: string, actorEmail: string): Promise<void> {
    const ptr = this.getPluginPointer(pluginId);
    if (!ptr) throw new Error(`Plugin "${pluginId}" is not installed.`);
    const pluginRoot = resolveConfinedPath(this.storage.installedDir, pluginId);
    removeDirectorySafe(pluginRoot, this.storage.installedDir);
    const db = this.getDb();
    await db.query(`DELETE FROM ${db.table('tenant_plugins')} WHERE plugin_id = ?`, [pluginId]);
    await this.logHistory({
      pluginId,
      action: 'uninstall',
      fromVersion: ptr.activeVersion,
      toVersion: null,
      publisherId: ptr.publisherId,
      keyId: ptr.keyId,
      status: 'succeeded',
      summary: `Uninstalled plugin ${pluginId} (v${ptr.activeVersion})`,
      actorEmail,
    });
  }

  public async assignPluginToTenant(params: {
    tenantId: string;
    pluginId: string;
    enabled: boolean;
    actorEmail: string;
  }): Promise<void> {
    const db = this.getDb();
    const now = new Date().toISOString();
    const existing = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('tenant_plugins')} WHERE tenant_id = ? AND plugin_id = ? LIMIT 1`,
      [params.tenantId, params.pluginId]
    );
    if (existing.rows.length > 0) {
      await db.query(
        `UPDATE ${db.table('tenant_plugins')} SET enabled = ?, assigned_by = ?, updated_at = ? WHERE tenant_id = ? AND plugin_id = ?`,
        [params.enabled ? 1 : 0, params.actorEmail, now, params.tenantId, params.pluginId]
      );
    } else {
      await db.query(
        `INSERT INTO ${db.table('tenant_plugins')} (tenant_id, plugin_id, enabled, assigned_by, updated_at) VALUES (?, ?, ?, ?, ?)`,
        [params.tenantId, params.pluginId, params.enabled ? 1 : 0, params.actorEmail, now]
      );
    }
  }

  public async listInstallHistory(pluginId?: string, limit = 50): Promise<Record<string, unknown>[]> {
    const db = this.getDb();
    const safeLimit = Math.max(1, Math.min(200, limit));
    if (pluginId) {
      const res = await db.query(
        `SELECT * FROM ${db.table('plugin_install_history')} WHERE plugin_id = ? ORDER BY id DESC LIMIT ?`,
        [pluginId, safeLimit]
      );
      return res.rows;
    }
    const res = await db.query(
      `SELECT * FROM ${db.table('plugin_install_history')} ORDER BY id DESC LIMIT ?`,
      [safeLimit]
    );
    return res.rows;
  }
}
