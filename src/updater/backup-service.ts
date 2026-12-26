import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ZipArchive } from 'archiver';
import yauzl from 'yauzl';
import type { AppPaths } from '../core/paths.js';
import type { DatabaseAdapter } from '../database/types.js';
import { validateSafeIdentifier } from '../database/types.js';
import { sha256Buffer, sha256File } from './crypto.js';
import { atomicWriteFile, getAvailableDiskBytes, resolveConfinedPath } from '../utilities/fs-safe.js';

export interface BackupRecord {
  id: number;
  backup_id: string;
  version: string;
  trigger_type: string;
  file_path: string;
  checksum_sha256: string;
  size_bytes: number;
  status: string;
  verified: number;
  metadata_json: string;
  created_by: string | null;
  created_at: string;
}

export interface BackupPayloadMetadata {
  backupId: string;
  version: string;
  driver: 'mariadb' | 'sqlite';
  tablePrefix: string;
  tables: string[];
  rowCounts: Record<string, number>;
  createdAt: string;
  createdBy: string | null;
  releaseReference: string;
  hasConfigSnapshot: boolean;
}

export interface BackupDumpFile {
  metadata: BackupPayloadMetadata;
  schema: Record<string, string>;
  data: Record<string, Record<string, unknown>[]>;
}

/**
 * Pure Node.js backup & restore service (does not require mysqldump or mariadb-dump binaries).
 * Archives complete database schema DDL, parameterized table rows, configuration snapshot,
 * active release metadata, and SHA-256 checksum verification inside private storage.
 */
export class BackupService {
  private readonly paths: AppPaths;
  private readonly getDb: () => DatabaseAdapter;

  constructor(paths: AppPaths, getDb: () => DatabaseAdapter) {
    this.paths = paths;
    this.getDb = getDb;
  }

  public async createBackup(params: {
    version: string;
    triggerType: 'pre-update' | 'manual' | 'pre-rollback';
    createdBy?: string | null;
    simulateFailure?: boolean;
  }): Promise<BackupRecord> {
    if (params.simulateFailure) {
      throw new Error('Simulated backup failure: backup archive could not be created.');
    }

    const freeBytes = getAvailableDiskBytes(this.paths.backupsDir);
    if (freeBytes >= 0 && freeBytes < 32 * 1024 * 1024) {
      throw new Error('Insufficient disk space to create a verified pre-update backup (minimum 32 MB required).');
    }

    const db = this.getDb();
    const backupId = `bkp_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(4).toString('hex')}`;
    const fileName = `${backupId}.zip`;
    const archivePath = resolveConfinedPath(this.paths.backupsDir, fileName);
    const createdAt = new Date().toISOString();

    const allTables = await db.listTables();
    const schema: Record<string, string> = {};
    const data: Record<string, Record<string, unknown>[]> = {};
    const rowCounts: Record<string, number> = {};

    for (const tbl of allTables) {
      schema[tbl] = await db.exportSchemaDdl(tbl);
      const rows = await db.dumpTableRows(tbl);
      data[tbl] = rows;
      rowCounts[tbl] = rows.length;
    }

    const metadata: BackupPayloadMetadata = {
      backupId,
      version: params.version,
      driver: db.driver,
      tablePrefix: db.prefix,
      tables: allTables,
      rowCounts,
      createdAt,
      createdBy: params.createdBy || null,
      releaseReference: params.version,
      hasConfigSnapshot: fs.existsSync(this.paths.configFile),
    };

    const dumpPayload: BackupDumpFile = { metadata, schema, data };
    const dumpBytes = Buffer.from(JSON.stringify(dumpPayload), 'utf8');
    const dumpChecksum = sha256Buffer(dumpBytes);

    let configBytes: Buffer | null = null;
    if (fs.existsSync(this.paths.configFile)) {
      configBytes = fs.readFileSync(this.paths.configFile);
    }

    const manifestBytes = Buffer.from(
      JSON.stringify({
        backupId,
        version: params.version,
        createdAt,
        files: {
          'database-dump.json': dumpChecksum,
          ...(configBytes ? { 'config-snapshot.json': sha256Buffer(configBytes) } : {}),
        },
      }, null, 2),
      'utf8'
    );

    fs.mkdirSync(this.paths.backupsDir, { recursive: true, mode: 0o750 });
    await new Promise<void>((resolve, reject) => {
      const output = fs.createWriteStream(archivePath, { mode: 0o600 });
      const archive = new ZipArchive({ zlib: { level: 6 } });

      output.on('close', () => resolve());
      output.on('error', reject);
      archive.on('error', reject);

      archive.pipe(output);
      archive.append(manifestBytes, { name: 'backup-manifest.json' });
      archive.append(dumpBytes, { name: 'database-dump.json' });
      if (configBytes) {
        archive.append(configBytes, { name: 'config-snapshot.json' });
      }
      void archive.finalize();
    });

    const stat = fs.statSync(archivePath);
    const checksum = await sha256File(archivePath);

    // Verify archive integrity immediately after creation
    const verified = await this.verifyBackupArchive(archivePath);
    if (!verified) {
      throw new Error('Backup integrity verification failed immediately after archive creation.');
    }

    await db.query(
      `INSERT INTO ${db.table('backups')}
        (backup_id, version, trigger_type, file_path, checksum_sha256, size_bytes, status, verified, metadata_json, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ready', 1, ?, ?, ?)`,
      [
        backupId,
        params.version,
        params.triggerType,
        fileName,
        checksum,
        stat.size,
        JSON.stringify(metadata),
        params.createdBy || null,
        createdAt,
      ]
    );

    const res = await db.query<BackupRecord>(
      `SELECT * FROM ${db.table('backups')} WHERE backup_id = ? LIMIT 1`,
      [backupId]
    );
    return res.rows[0]!;
  }

  public async listBackups(limit = 30): Promise<BackupRecord[]> {
    const db = this.getDb();
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const res = await db.query<BackupRecord>(
      `SELECT * FROM ${db.table('backups')} ORDER BY created_at DESC, id DESC LIMIT ${safeLimit}`
    );
    return res.rows;
  }

  public async getBackupById(backupId: string): Promise<BackupRecord | null> {
    const db = this.getDb();
    const res = await db.query<BackupRecord>(
      `SELECT * FROM ${db.table('backups')} WHERE backup_id = ? LIMIT 1`,
      [backupId]
    );
    return res.rows[0] || null;
  }

  private readArchiveEntries(archivePath: string): Promise<Map<string, Buffer>> {
    return new Promise((resolve, reject) => {
      const files = new Map<string, Buffer>();
      yauzl.open(archivePath, { lazyEntries: true }, (err, zip) => {
        if (err || !zip) return reject(err || new Error('Failed to open backup ZIP'));
        zip.on('error', reject);
        zip.on('entry', (entry) => {
          zip.openReadStream(entry, (sErr, stream) => {
            if (sErr || !stream) return reject(sErr || new Error('Stream error'));
            const chunks: Buffer[] = [];
            stream.on('data', (c: Buffer) => chunks.push(c));
            stream.on('error', reject);
            stream.on('end', () => {
              files.set(entry.fileName, Buffer.concat(chunks));
              zip.readEntry();
            });
          });
        });
        zip.on('end', () => resolve(files));
        zip.readEntry();
      });
    });
  }

  public async verifyBackupArchive(archivePath: string): Promise<boolean> {
    try {
      const files = await this.readArchiveEntries(archivePath);
      const manifestBuf = files.get('backup-manifest.json');
      const dumpBuf = files.get('database-dump.json');
      if (!manifestBuf || !dumpBuf) return false;
      const manifest = JSON.parse(manifestBuf.toString('utf8')) as {
        files: Record<string, string>;
      };
      if (sha256Buffer(dumpBuf) !== manifest.files['database-dump.json']) return false;
      const configBuf = files.get('config-snapshot.json');
      if (manifest.files['config-snapshot.json'] && (!configBuf || sha256Buffer(configBuf) !== manifest.files['config-snapshot.json'])) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Restores a verified backup archive into the target database (used for rollback and recovery).
   * Preserves active session rows if preserveSessions=true so the operator stays authenticated.
   */
  public async restoreBackup(
    backupId: string,
    options?: { targetDb?: DatabaseAdapter; restoreConfig?: boolean; preserveSessions?: boolean }
  ): Promise<{ restoredTables: string[]; restoredVersion: string }> {
    const record = await this.getBackupById(backupId);
    if (!record) {
      throw new Error(`Backup "${backupId}" not found.`);
    }
    const archivePath = resolveConfinedPath(this.paths.backupsDir, record.file_path);
    if (!fs.existsSync(archivePath)) {
      throw new Error(`Backup archive file is missing on disk: ${record.file_path}`);
    }

    const actualSha = await sha256File(archivePath);
    if (actualSha !== record.checksum_sha256) {
      throw new Error('Backup checksum mismatch — archive may be corrupted or tampered with.');
    }

    const files = await this.readArchiveEntries(archivePath);
    const dumpBuf = files.get('database-dump.json');
    if (!dumpBuf) {
      throw new Error('Backup archive is missing database-dump.json');
    }
    const dump = JSON.parse(dumpBuf.toString('utf8')) as BackupDumpFile;
    const db = options?.targetDb ?? this.getDb();

    // Optionally snapshot active sessions before wiping/restoring
    let activeSessions: Record<string, unknown>[] = [];
    const sessionsTable = db.table('sessions');
    if (options?.preserveSessions) {
      try {
        activeSessions = await db.dumpTableRows(sessionsTable);
      } catch {
        activeSessions = [];
      }
    }

    // Disable FK checks briefly during full table restore
    if (db.driver === 'mariadb') {
      await db.executeDdl('SET FOREIGN_KEY_CHECKS = 0');
    } else {
      await db.executeDdl('PRAGMA foreign_keys = OFF');
    }

    const restoredTables: string[] = [];
    try {
      // Drop any tables created after the backup (e.g. from a rolled-back migration)
      const currentTables = await db.listTables();
      const backupTableSet = new Set(dump.metadata.tables);
      for (const cur of currentTables) {
        if (!backupTableSet.has(cur)) {
          const safe = validateSafeIdentifier(cur);
          await db.executeDdl(
            db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${safe}\`` : `DROP TABLE IF EXISTS "${safe}"`
          );
        }
      }

      // Restore schema + rows for each table in backup
      for (const tbl of dump.metadata.tables) {
        const safe = validateSafeIdentifier(tbl);
        const ddl = dump.schema[tbl];
        if (!ddl) continue;
        await db.executeDdl(
          db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${safe}\`` : `DROP TABLE IF EXISTS "${safe}"`
        );
        await db.executeDdl(ddl);

        const rows = dump.data[tbl] || [];
        if (rows.length > 0) {
          const cols = Object.keys(rows[0]!);
          const safeCols = cols.map((c) => validateSafeIdentifier(c));
          const colList = safeCols.map((c) => (db.driver === 'mariadb' ? `\`${c}\`` : `"${c}"`)).join(', ');
          const placeholders = safeCols.map(() => '?').join(', ');
          const quoteTbl = db.driver === 'mariadb' ? `\`${safe}\`` : `"${safe}"`;
          for (const row of rows) {
            const values = cols.map((c) => row[c] ?? null);
            await db.query(`INSERT INTO ${quoteTbl} (${colList}) VALUES (${placeholders})`, values);
          }
        }
        restoredTables.push(tbl);
      }

      // Re-insert preserved sessions so Super Admin isn't logged out unexpectedly during UI rollback
      if (options?.preserveSessions && activeSessions.length > 0) {
        const quoteSessions = db.driver === 'mariadb' ? `\`${sessionsTable}\`` : `"${sessionsTable}"`;
        for (const s of activeSessions) {
          const exists = await db.query<{ id: string }>(
            `SELECT id FROM ${quoteSessions} WHERE id = ? LIMIT 1`,
            [s.id]
          );
          if (exists.rows.length === 0) {
            const cols = Object.keys(s).map((c) => validateSafeIdentifier(c));
            const colList = cols.map((c) => (db.driver === 'mariadb' ? `\`${c}\`` : `"${c}"`)).join(', ');
            const placeholders = cols.map(() => '?').join(', ');
            await db.query(
              `INSERT INTO ${quoteSessions} (${colList}) VALUES (${placeholders})`,
              cols.map((c) => s[c] ?? null)
            );
          }
        }
      }
    } finally {
      if (db.driver === 'mariadb') {
        await db.executeDdl('SET FOREIGN_KEY_CHECKS = 1');
      } else {
        await db.executeDdl('PRAGMA foreign_keys = ON');
      }
    }

    if (options?.restoreConfig !== false) {
      const cfgBuf = files.get('config-snapshot.json');
      if (cfgBuf) {
        atomicWriteFile(this.paths.configFile, cfgBuf, 0o600);
      }
    }

    return { restoredTables, restoredVersion: dump.metadata.version };
  }

  public async pruneOldBackups(keepCount: number): Promise<number> {
    const keep = Math.max(2, Math.min(keepCount, 50));
    const all = await this.listBackups(100);
    if (all.length <= keep) return 0;

    const db = this.getDb();
    let removed = 0;
    for (const old of all.slice(keep)) {
      try {
        const filePath = resolveConfinedPath(this.paths.backupsDir, old.file_path);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        await db.query(`DELETE FROM ${db.table('backups')} WHERE backup_id = ?`, [old.backup_id]);
        removed++;
      } catch {
        // Ignore single delete error
      }
    }
    return removed;
  }
}
