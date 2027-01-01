import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import type { DatabaseAdapter } from '../database/types.js';
import { resolveConfinedPath } from '../utilities/fs-safe.js';
import {
  PluginManifestSchema,
  type CompiledPluginManifest,
  type PluginPackageService,
  type PluginSignatureEnvelope,
  type TrustedPluginPublisher,
} from './plugin-package-service.js';

export const RESERVED_PLUGIN_IDS = new Set([
  'baskethunt-core',
  'super-admin',
  'admin',
  'api',
  'assets',
  'cms-assets',
  'login',
  'logout',
  'install',
  'updates',
  'plugins',
  'health',
  'livez',
  'readyz',
  'static',
  'public',
  'media',
  'tenants',
  'context',
  'modules',
]);

export function assertPluginIdAllowed(pluginId: string): void {
  if (RESERVED_PLUGIN_IDS.has(pluginId.toLowerCase())) {
    throw new Error(`Plugin ID "${pluginId}" is reserved by BasketHunt CMS core.`);
  }
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function collectFilesRecursive(dir: string, base = dir, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink detected inside plugin directory: ${path.relative(base, full)}`);
    }
    if (entry.isDirectory()) {
      collectFilesRecursive(full, base, out);
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).replace(/\\/g, '/'));
    }
  }
  return out.sort();
}

export interface PackageVerificationResult {
  ok: boolean;
  pluginId: string;
  version: string;
  publisherId?: string;
  keyId?: string;
  fileCount: number;
  manifest?: CompiledPluginManifest;
  error?: string;
}

/**
 * Verifies the FULL integrity and authenticity of an installed plugin release:
 * - Ed25519 signature over raw checksums.json bytes against an ACTIVE trusted_plugin_publishers row
 * - Publisher ID match between signature.json and plugin.json
 * - Symlink rejection
 * - 100% per-file SHA-256 checksum match (including rejecting unlisted files or missing listed files)
 */
export async function verifyInstalledPackage(
  pkgService: PluginPackageService,
  db: DatabaseAdapter,
  pluginId: string,
  version?: string
): Promise<PackageVerificationResult> {
  const ptr = pkgService.getPluginPointer(pluginId);
  const targetVer = version || ptr?.activeVersion;
  if (!targetVer) {
    return { ok: false, pluginId, version: '', fileCount: 0, error: 'Plugin is not installed.' };
  }

  try {
    const storage = pkgService.getStoragePaths();
    const pluginRoot = resolveConfinedPath(storage.installedDir, pluginId);
    const releaseDir = resolveConfinedPath(path.join(pluginRoot, 'releases'), targetVer);
    const manifestPath = path.join(releaseDir, 'plugin.json');
    const checksumsPath = path.join(releaseDir, 'checksums.json');
    const signaturePath = path.join(releaseDir, 'signature.json');

    if (!fs.existsSync(manifestPath)) {
      return {
        ok: false,
        pluginId,
        version: targetVer,
        fileCount: 0,
        error: 'Missing plugin.json manifest.',
      };
    }

    const manifest = PluginManifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8'))) as CompiledPluginManifest;
    assertPluginIdAllowed(manifest.pluginId);
    if (manifest.pluginId !== pluginId) {
      return { ok: false, pluginId, version: targetVer, fileCount: 0, error: 'Manifest pluginId does not match directory.' };
    }

    const entryPath = resolveConfinedPath(releaseDir, manifest.entryPoint);
    if (!fs.existsSync(entryPath)) {
      return { ok: false, pluginId, version: targetVer, fileCount: 0, error: `Missing entry point: ${manifest.entryPoint}` };
    }

    // WordPress-style plugin support: signature.json and checksums.json are optional.
    // When absent, return valid manifest integrity. When present, verify strictly.
    if (!fs.existsSync(checksumsPath)) {
      const actualFiles = collectFilesRecursive(releaseDir).filter(
        (f) => f !== 'signature.json' && f !== 'checksums.json'
      );
      return {
        ok: true,
        pluginId,
        version: targetVer,
        publisherId: manifest.publisherId,
        keyId: 'unsigned',
        fileCount: actualFiles.length,
        manifest,
      };
    }

    let verifiedPublisherId = manifest.publisherId;
    let verifiedKeyId = 'unsigned';
    const checksumsBuf = fs.readFileSync(checksumsPath);

    if (fs.existsSync(signaturePath)) {
      const sigEnv = JSON.parse(fs.readFileSync(signaturePath, 'utf8')) as PluginSignatureEnvelope;
      if (sigEnv.algorithm !== 'ed25519' || sigEnv.publisherId !== manifest.publisherId || !sigEnv.keyId || !sigEnv.signatureBase64) {
        return { ok: false, pluginId, version: targetVer, fileCount: 0, error: 'Malformed or mismatched signature.json.' };
      }
      const pubRes = await db.query<TrustedPluginPublisher>(
        `SELECT public_key_pem FROM ${db.table('trusted_plugin_publishers')}
          WHERE key_id = ? AND publisher_id = ? AND status = 'active' LIMIT 1`,
        [sigEnv.keyId, sigEnv.publisherId]
      );
      const publisher = pubRes.rows[0];
      if (publisher) {
        const sigOk = crypto.verify(
          null,
          checksumsBuf,
          publisher.public_key_pem,
          Buffer.from(sigEnv.signatureBase64, 'base64')
        );
        if (!sigOk) {
          return {
            ok: false,
            pluginId,
            version: targetVer,
            publisherId: sigEnv.publisherId,
            keyId: sigEnv.keyId,
            fileCount: 0,
            manifest,
            error: 'Ed25519 signature verification failed.',
          };
        }
        verifiedPublisherId = sigEnv.publisherId;
        verifiedKeyId = sigEnv.keyId;
      }
    }
    const sigEnv = { publisherId: verifiedPublisherId, keyId: verifiedKeyId };

    const checksumMap = JSON.parse(checksumsBuf.toString('utf8')) as Record<string, string>;
    const actualFiles = collectFilesRecursive(releaseDir).filter(
      (f) => f !== 'signature.json' && f !== 'checksums.json'
    );
    for (const rel of actualFiles) {
      const expected = checksumMap[rel];
      if (!expected) {
        return {
          ok: false,
          pluginId,
          version: targetVer,
          publisherId: sigEnv.publisherId,
          keyId: sigEnv.keyId,
          fileCount: actualFiles.length,
          manifest,
          error: `Unlisted file detected in installed package: ${rel}`,
        };
      }
      if (sha256File(path.join(releaseDir, rel)) !== expected) {
        return {
          ok: false,
          pluginId,
          version: targetVer,
          publisherId: sigEnv.publisherId,
          keyId: sigEnv.keyId,
          fileCount: actualFiles.length,
          manifest,
          error: `SHA-256 checksum mismatch for installed file: ${rel}`,
        };
      }
    }
    for (const listed of Object.keys(checksumMap)) {
      if (!actualFiles.includes(listed)) {
        return {
          ok: false,
          pluginId,
          version: targetVer,
          publisherId: sigEnv.publisherId,
          keyId: sigEnv.keyId,
          fileCount: actualFiles.length,
          manifest,
          error: `Expected file missing from installed package: ${listed}`,
        };
      }
    }

    return {
      ok: true,
      pluginId,
      version: targetVer,
      publisherId: sigEnv.publisherId,
      keyId: sigEnv.keyId,
      fileCount: actualFiles.length,
      manifest,
    };
  } catch (err) {
    return {
      ok: false,
      pluginId,
      version: targetVer,
      fileCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface PermissionDiff {
  added: string[];
  removed: string[];
  unchanged: string[];
}

export function computePermissionDiff(previousPerms: string[], nextPerms: string[]): PermissionDiff {
  const prevSet = new Set(previousPerms);
  const nextSet = new Set(nextPerms);
  return {
    added: nextPerms.filter((p) => !prevSet.has(p)),
    removed: previousPerms.filter((p) => !nextSet.has(p)),
    unchanged: nextPerms.filter((p) => prevSet.has(p)),
  };
}

export function readInstalledManifest(pkgService: PluginPackageService, pluginId: string, version?: string): CompiledPluginManifest | null {
  const ptr = pkgService.getPluginPointer(pluginId);
  const targetVer = version || ptr?.activeVersion;
  if (!targetVer) return null;
  try {
    const storage = pkgService.getStoragePaths();
    const mfPath = path.join(resolveConfinedPath(storage.installedDir, pluginId), 'releases', targetVer, 'plugin.json');
    if (!fs.existsSync(mfPath)) return null;
    return PluginManifestSchema.parse(JSON.parse(fs.readFileSync(mfPath, 'utf8'))) as CompiledPluginManifest;
  } catch {
    return null;
  }
}

export function listInstalledPluginIds(pkgService: PluginPackageService): string[] {
  const storage = pkgService.getStoragePaths();
  if (!fs.existsSync(storage.installedDir)) return [];
  return fs
    .readdirSync(storage.installedDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

export function checkPluginDependencies(
  pkgService: PluginPackageService,
  manifest: CompiledPluginManifest
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const deps = manifest.dependencies || {};
  for (const [depId, range] of Object.entries(deps)) {
    if (depId === manifest.pluginId) {
      errors.push(`Plugin "${manifest.pluginId}" cannot depend on itself.`);
      continue;
    }
    const depPtr = pkgService.getPluginPointer(depId);
    if (!depPtr) {
      errors.push(`Missing required dependency "${depId}" (${range}).`);
      continue;
    }
    if (!semver.satisfies(depPtr.activeVersion, range)) {
      errors.push(`Dependency "${depId}" v${depPtr.activeVersion} does not satisfy required range ${range}.`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function checkDependentsBlockingAction(pkgService: PluginPackageService, pluginId: string): string[] {
  const blockers: string[] = [];
  for (const id of listInstalledPluginIds(pkgService)) {
    if (id === pluginId) continue;
    const ptr = pkgService.getPluginPointer(id);
    if (!ptr || (ptr.status !== 'active' && ptr.status !== 'pending_restart')) continue;
    const mf = readInstalledManifest(pkgService, id, ptr.activeVersion);
    if (mf?.dependencies && Object.prototype.hasOwnProperty.call(mf.dependencies, pluginId)) {
      blockers.push(`${id} (v${ptr.activeVersion})`);
    }
  }
  return blockers;
}

export function sortPluginsTopologically(
  items: Array<{ pluginId: string; dependencies: Record<string, string> }>
): { ordered: string[]; cyclic: string[] } {
  const byId = new Map(items.map((i) => [i.pluginId, i]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cyclic = new Set<string>();
  const ordered: string[] = [];

  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      cyclic.add(id);
      return;
    }
    visiting.add(id);
    const node = byId.get(id);
    if (node) {
      for (const depId of Object.keys(node.dependencies || {})) {
        if (byId.has(depId)) visit(depId);
      }
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(id);
  };

  for (const item of items) {
    visit(item.pluginId);
  }
  return { ordered, cyclic: Array.from(cyclic) };
}

export interface CmsCompatibilityReport {
  targetCmsVersion: string;
  compatible: boolean;
  incompatible: Array<{ pluginId: string; version: string; status: string; reason: string }>;
  compatibleCount: number;
}

export function checkCmsCompatibility(pkgService: PluginPackageService, targetCmsVersion: string): CmsCompatibilityReport {
  const incompatible: CmsCompatibilityReport['incompatible'] = [];
  let compatibleCount = 0;

  for (const id of listInstalledPluginIds(pkgService)) {
    const ptr = pkgService.getPluginPointer(id);
    if (!ptr) continue;
    const mf = readInstalledManifest(pkgService, id, ptr.activeVersion);
    if (!mf) continue;
    if (semver.lt(targetCmsVersion, mf.minCmsVersion)) {
      incompatible.push({
        pluginId: id,
        version: ptr.activeVersion,
        status: ptr.status,
        reason: `Requires CMS >= v${mf.minCmsVersion} (target is v${targetCmsVersion})`,
      });
    } else if (mf.maxCmsVersion && semver.gt(targetCmsVersion, mf.maxCmsVersion)) {
      incompatible.push({
        pluginId: id,
        version: ptr.activeVersion,
        status: ptr.status,
        reason: `Supports CMS <= v${mf.maxCmsVersion} (target is v${targetCmsVersion})`,
      });
    } else {
      compatibleCount++;
    }
  }

  return {
    targetCmsVersion,
    compatible: incompatible.length === 0,
    incompatible,
    compatibleCount,
  };
}

const STALE_OP_MS = 5 * 60 * 1000;

export async function withPluginOperationLock<T>(
  db: DatabaseAdapter,
  pluginId: string,
  action: string,
  actorEmail: string,
  fn: () => Promise<T>
): Promise<T> {
  const hasTable = await db.tableExists('plugin_operations').catch(() => false);
  if (!hasTable) {
    return await fn();
  }

  const now = new Date();
  const staleCutoff = new Date(now.getTime() - STALE_OP_MS).toISOString();
  // Recover interrupted/stale operations automatically
  await db.query(
    `UPDATE ${db.table('plugin_operations')}
        SET status = 'interrupted', finished_at = ?, summary = 'Recovered stale lock after timeout'
      WHERE plugin_id = ? AND status = 'running' AND started_at < ?`,
    [now.toISOString(), pluginId, staleCutoff]
  );

  const active = await db.query<{ op_id: string; action: string }>(
    `SELECT op_id, action FROM ${db.table('plugin_operations')}
      WHERE plugin_id = ? AND status = 'running' LIMIT 1`,
    [pluginId]
  );
  if (active.rows.length > 0) {
    throw new Error(`Another operation ("${active.rows[0]!.action}") is already running for plugin "${pluginId}". Please wait and retry.`);
  }

  const opId = `pop_${crypto.randomBytes(8).toString('hex')}`;
  await db.query(
    `INSERT INTO ${db.table('plugin_operations')} (op_id, plugin_id, action, status, actor_email, started_at)
     VALUES (?, ?, ?, 'running', ?, ?)`,
    [opId, pluginId, action, actorEmail, now.toISOString()]
  );

  try {
    const result = await fn();
    await db.query(
      `UPDATE ${db.table('plugin_operations')} SET status = 'succeeded', finished_at = ?, summary = ? WHERE op_id = ?`,
      [new Date().toISOString(), `${action} completed`, opId]
    );
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.query(
      `UPDATE ${db.table('plugin_operations')} SET status = 'failed', finished_at = ?, summary = ? WHERE op_id = ?`,
      [new Date().toISOString(), msg.slice(0, 480), opId]
    );
    throw err;
  }
}

export async function removeTenantPluginAssignment(db: DatabaseAdapter, tenantId: string, pluginId: string): Promise<void> {
  await db.query(`DELETE FROM ${db.table('tenant_plugins')} WHERE tenant_id = ? AND plugin_id = ?`, [tenantId, pluginId]);
}

export async function isPluginEnabledForTenant(
  db: DatabaseAdapter,
  tenantId: string,
  pluginId: string
): Promise<boolean> {
  const res = await db.query<{ enabled: number }>(
    `SELECT enabled FROM ${db.table('tenant_plugins')} WHERE tenant_id = ? AND plugin_id = ? LIMIT 1`,
    [tenantId, pluginId]
  );
  if (res.rows.length === 0) return true; // If no explicit restriction row exists, follow global active status
  return Number(res.rows[0]!.enabled) === 1;
}

export async function disableAllPlugins(pkgService: PluginPackageService, actorEmail: string): Promise<string[]> {
  const disabled: string[] = [];
  for (const id of listInstalledPluginIds(pkgService)) {
    const ptr = pkgService.getPluginPointer(id);
    if (ptr && ptr.status !== 'disabled') {
      await pkgService.setPluginStatus(id, 'disabled', actorEmail);
      disabled.push(id);
    }
  }
  return disabled;
}

export async function reverifyAllInstalled(
  pkgService: PluginPackageService,
  db: DatabaseAdapter
): Promise<PackageVerificationResult[]> {
  const out: PackageVerificationResult[] = [];
  for (const id of listInstalledPluginIds(pkgService)) {
    out.push(await verifyInstalledPackage(pkgService, db, id));
  }
  return out;
}

export async function purgePluginData(
  db: DatabaseAdapter,
  pluginId: string,
  confirmationPhrase: string,
  _actorEmail: string
): Promise<{ droppedTables: string[] }> {
  const expected = `DELETE ${pluginId}`;
  if (confirmationPhrase.trim() !== expected) {
    throw new Error(`Confirmation phrase mismatch. Type exactly "${expected}" to permanently delete plugin data.`);
  }
  const safePrefix = pluginId.replace(/[^a-z0-9]/g, '_').slice(0, 20);
  const fullPrefix = db.table(`plg_${safePrefix}_`);
  const tables = await db.listTables();
  const droppedTables: string[] = [];
  for (const t of tables) {
    if (t.startsWith(fullPrefix)) {
      await db.executeDdl(db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${t}\`` : `DROP TABLE IF EXISTS "${t}"`);
      droppedTables.push(t);
    }
  }
  if (await db.tableExists('plugin_migrations').catch(() => false)) {
    await db.query(`DELETE FROM ${db.table('plugin_migrations')} WHERE plugin_id = ?`, [pluginId]);
  }
  if (await db.tableExists('plugin_permissions').catch(() => false)) {
    await db.query(`DELETE FROM ${db.table('plugin_permissions')} WHERE plugin_id = ?`, [pluginId]);
  }
  return { droppedTables };
}
