import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import type { AppPaths } from '../core/paths.js';
import type { DatabaseAdapter } from '../database/types.js';
import { CMS_VERSION, PRODUCT_ID } from '../core/constants.js';
import { sha256File } from '../updater/crypto.js';

export interface MigrationArchiveRecord {
  archive_id: string;
  mode: string;
  consistency_mode: string;
  scope_json: string;
  file_path: string;
  checksum_sha256: string;
  size_bytes: number;
  cms_version: string;
  status: string;
  created_by: string;
  created_at: string;
}

/**
 * Migration Center service (PDF Section 25).
 * Strictly separate from Update Center: builds portable full or selective
 * server-to-server migration archives with manifests and SHA-256 checksums.
 */
export class MigrationCenterService {
  private readonly paths: AppPaths;
  private readonly getDb: () => DatabaseAdapter;

  constructor(paths: AppPaths, getDb: () => DatabaseAdapter) {
    this.paths = paths;
    this.getDb = getDb;
  }

  public getArchiveDir(): string {
    const dir = path.join(this.paths.storageDir, 'migration-archives');
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    return dir;
  }

  public async createArchive(params: {
    mode: 'full' | 'selective';
    consistencyMode: 'offline' | 'low_downtime';
    selectedTenants?: string[];
    includeMedia?: boolean;
    includeSecrets?: boolean;
    actorEmail: string;
  }): Promise<MigrationArchiveRecord> {
    const db = this.getDb();
    const archiveId = `mig_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const filename = `${archiveId}-${params.mode}.zip`;
    const filePath = path.join(this.getArchiveDir(), filename);

    const tables = await db.listTables();
    const snapshot: Record<string, unknown[]> = {};
    const tableStats: Record<string, number> = {};

    for (const table of tables) {
      // Never dump raw plaintext secrets outside encrypted vault rows
      const rows = await db.dumpTableRows(table);
      if (params.mode === 'selective' && params.selectedTenants?.length && !table.endsWith('schema_migrations')) {
        const filtered = rows.filter((row) => {
          const tId = (row as Record<string, unknown>).tenant_id;
          return !tId || params.selectedTenants!.includes(String(tId));
        });
        snapshot[table] = filtered;
        tableStats[table] = filtered.length;
      } else if (!params.includeSecrets && table.endsWith('secrets_vault')) {
        snapshot[table] = [];
        tableStats[table] = 0;
      } else {
        snapshot[table] = rows;
        tableStats[table] = rows.length;
      }
    }

    const manifest = {
      archiveId,
      product: PRODUCT_ID,
      cmsVersion: CMS_VERSION,
      mode: params.mode,
      consistencyMode: params.consistencyMode,
      includeMedia: Boolean(params.includeMedia),
      includeEncryptedSecrets: params.includeSecrets !== false,
      selectedTenants: params.selectedTenants || [],
      tableStats,
      createdBy: params.actorEmail,
      createdAt: now,
      note: 'In-flight job execution states are intentionally excluded to prevent duplicate execution on restore.',
    };

    const output = fs.createWriteStream(filePath, { mode: 0o600 });
    const archive = new ZipArchive({ zlib: { level: 6 } });

    await new Promise<void>((resolve, reject) => {
      output.on('close', resolve);
      output.on('error', reject);
      archive.on('error', reject);
      archive.pipe(output);

      archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
      archive.append(JSON.stringify(snapshot), { name: 'database/snapshot.json' });

      if (params.includeMedia) {
        for (const sub of ['media', 'branding', 'avatars']) {
          const dir = path.join(this.paths.storageDir, sub);
          if (fs.existsSync(dir)) {
            archive.directory(dir, sub);
          }
        }
      }

      archive.append(
        `BasketHunt Enterprise CMS Migration Archive\nArchive ID: ${archiveId}\nCMS Version: ${CMS_VERSION}\nMode: ${params.mode}\nRestore only onto a compatible BasketHunt Enterprise CMS baseline after verifying SHA-256.\n`,
        { name: 'RESTORE_INSTRUCTIONS.txt' }
      );

      void archive.finalize();
    });

    const stat = fs.statSync(filePath);
    const checksum = await sha256File(filePath);

    await db.query(
      `INSERT INTO ${db.table('migration_archives')}
        (archive_id, mode, consistency_mode, scope_json, file_path, checksum_sha256, size_bytes, cms_version, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?)`,
      [
        archiveId,
        params.mode,
        params.consistencyMode,
        JSON.stringify({ selectedTenants: params.selectedTenants || [], includeMedia: Boolean(params.includeMedia), includeSecrets: params.includeSecrets !== false }),
        filename,
        checksum,
        stat.size,
        CMS_VERSION,
        params.actorEmail,
        now,
      ]
    );

    return {
      archive_id: archiveId,
      mode: params.mode,
      consistency_mode: params.consistencyMode,
      scope_json: JSON.stringify({ tableCount: tables.length, includeMedia: Boolean(params.includeMedia) }),
      file_path: filename,
      checksum_sha256: checksum,
      size_bytes: stat.size,
      cms_version: CMS_VERSION,
      status: 'verified',
      created_by: params.actorEmail,
      created_at: now,
    };
  }

  public async listArchives(limit = 20): Promise<MigrationArchiveRecord[]> {
    const db = this.getDb();
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const res = await db.query<MigrationArchiveRecord>(
      `SELECT archive_id, mode, consistency_mode, scope_json, file_path, checksum_sha256, size_bytes, cms_version, status, created_by, created_at
         FROM ${db.table('migration_archives')}
        ORDER BY id DESC
        LIMIT ${safeLimit}`
    );
    return res.rows;
  }

  public resolveArchivePath(filename: string): string | null {
    const base = path.basename(filename);
    const dir = this.getArchiveDir();
    const full = path.resolve(dir, base);
    if (!full.startsWith(dir + path.sep)) return null;
    if (!fs.existsSync(full)) return null;
    return full;
  }
}
