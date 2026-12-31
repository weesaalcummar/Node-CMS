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

export type BackupCategory = 'database' | 'config' | 'media' | 'plugins' | 'complete';

export interface BackupPayloadMetadata {
  backupId: string;
  version: string;
  driver: 'mariadb' | 'sqlite';
  tablePrefix: string;
  category?: BackupCategory;
  encrypted?: boolean;
  isProtected?: boolean;
  tables: string[];
  indexes?: Record<string, string[]>;
  views?: string[];
  rowCounts: Record<string, number>;
  createdAt: string;
  createdBy: string | null;
  releaseReference: string;
  hasConfigSnapshot: boolean;
  mediaFileCount?: number;
  pluginFileCount?: number;
}

export interface BackupDumpFile {
  metadata: BackupPayloadMetadata;
  schema: Record<string, string>;
  views?: Array<{ name: string; sql: string }>;
  data: Record<string, Record<string, unknown>[]>;
}

function splitSqlStatements(ddl: string): string[] {
  const statements: string[] = [];
  let current = '';
  let quote: "'" | '"' | '`' | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < ddl.length; i++) {
    const ch = ddl[i]!;
    const next = ddl[i + 1] ?? '';

    if (inLineComment) {
      current += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === '*' && next === '/') {
        current += '/';
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === '\\' && quote !== '"') {
        if (next) {
          current += next;
          i++;
        }
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          current += next;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (ch === '-' && next === '-') {
      inLineComment = true;
      current += ch;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/**
 * Pure Node.js backup & restore service (does not require mysqldump or mariadb-dump binaries).
 * Archives complete database schema DDL (tables, indexes, triggers, views), parameterized table rows,
 * configuration snapshot, active release metadata, and SHA-256 checksum verification inside private storage.
 */
export class BackupService {
  private readonly paths: AppPaths;
  private readonly getDb: () => DatabaseAdapter;

  constructor(paths: AppPaths, getDb: () => DatabaseAdapter) {
    this.paths = paths;
    this.getDb = getDb;
  }

  private getEncryptionKeyPath(): string {
    return path.join(this.paths.configDir, 'backup-key.hex');
  }

  private getOrCreateEncryptionKey(): Buffer {
    const envHex = process.env.BH_BACKUP_ENCRYPTION_KEY?.trim();
    if (envHex && /^[a-f0-9]{64}$/i.test(envHex)) {
      return Buffer.from(envHex, 'hex');
    }
    const keyPath = this.getEncryptionKeyPath();
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        return Buffer.from(hex, 'hex');
      }
    }
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o750 });
    const key = crypto.randomBytes(32);
    atomicWriteFile(keyPath, key.toString('hex') + '\n', 0o600);
    return key;
  }

  private encryptBytes(plain: Buffer): Buffer {
    const key = this.getOrCreateEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from('BHE1', 'ascii'), iv, tag, enc]);
  }

  private decryptBytes(payload: Buffer): Buffer {
    if (payload.length < 32 || payload.subarray(0, 4).toString('ascii') !== 'BHE1') {
      throw new Error('Invalid encrypted backup payload header.');
    }
    const key = this.getOrCreateEncryptionKey();
    const iv = payload.subarray(4, 16);
    const tag = payload.subarray(16, 32);
    const ciphertext = payload.subarray(32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  private collectDirectoryFiles(baseDir: string, zipPrefix: string): Array<{ zipPath: string; diskPath: string }> {
    const out: Array<{ zipPath: string; diskPath: string }> = [];
    if (!fs.existsSync(baseDir)) return out;
    const walk = (dir: string, rel: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, nextRel);
        } else if (entry.isFile()) {
          out.push({ zipPath: `${zipPrefix}/${nextRel}`, diskPath: full });
        }
      }
    };
    walk(baseDir, '');
    return out;
  }

  public async createBackup(params: {
    version: string;
    triggerType: 'pre-update' | 'manual' | 'pre-rollback' | 'scheduled';
    category?: BackupCategory;
    encrypt?: boolean;
    isProtected?: boolean;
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

    const category: BackupCategory = params.category || 'complete';
    const includeDb = category === 'database' || category === 'complete';
    const includeConfig = category === 'config' || category === 'complete' || category === 'database';
    const includeMedia = category === 'media' || category === 'complete';
    const includePlugins = category === 'plugins' || category === 'complete';
    const encrypt = Boolean(params.encrypt);

    const db = this.getDb();
    const backupId = `bkp_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(4).toString('hex')}`;
    const fileName = `${backupId}.zip`;
    const archivePath = resolveConfinedPath(this.paths.backupsDir, fileName);
    const createdAt = new Date().toISOString();

    const allTables = includeDb ? await db.listTables() : [];
    const allViews = includeDb ? await db.listViews() : [];
    const schema: Record<string, string> = {};
    const indexes: Record<string, string[]> = {};
    const data: Record<string, Record<string, unknown>[]> = {};
    const rowCounts: Record<string, number> = {};

    for (const tbl of allTables) {
      schema[tbl] = await db.exportSchemaDdl(tbl);
      const tblIndexes = await db.listIndexes(tbl);
      indexes[tbl] = tblIndexes.map((idx) => idx.name);
      const rows = await db.dumpTableRows(tbl);
      data[tbl] = rows;
      rowCounts[tbl] = rows.length;
    }

    const mediaFiles = includeMedia ? this.collectDirectoryFiles(path.join(this.paths.storageDir, 'media'), 'media') : [];
    const pluginFiles = includePlugins ? this.collectDirectoryFiles(path.join(this.paths.sharedRoot, 'plugins'), 'plugins') : [];

    const metadata: BackupPayloadMetadata = {
      backupId,
      version: params.version,
      driver: db.driver,
      tablePrefix: db.prefix,
      category,
      encrypted: encrypt,
      isProtected: Boolean(params.isProtected),
      tables: allTables,
      indexes,
      views: allViews.map((v) => v.name),
      rowCounts,
      createdAt,
      createdBy: params.createdBy || null,
      releaseReference: params.version,
      hasConfigSnapshot: includeConfig && fs.existsSync(this.paths.configFile),
      mediaFileCount: mediaFiles.length,
      pluginFileCount: pluginFiles.length,
    };

    const dumpPayload: BackupDumpFile = { metadata, schema, views: allViews, data };
    const rawDumpBytes = Buffer.from(JSON.stringify(dumpPayload), 'utf8');
    const dumpBytes = encrypt ? this.encryptBytes(rawDumpBytes) : rawDumpBytes;
    const dumpChecksum = sha256Buffer(dumpBytes);

    let configBytes: Buffer | null = null;
    if (includeConfig && fs.existsSync(this.paths.configFile)) {
      const rawCfg = fs.readFileSync(this.paths.configFile);
      configBytes = encrypt ? this.encryptBytes(rawCfg) : rawCfg;
    }

    const manifestBytes = Buffer.from(
      JSON.stringify({
        backupId,
        version: params.version,
        category,
        encrypted: encrypt,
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
      for (const mf of mediaFiles) {
        archive.file(mf.diskPath, { name: mf.zipPath });
      }
      for (const pf of pluginFiles) {
        archive.file(pf.diskPath, { name: pf.zipPath });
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
    options?: { targetDb?: DatabaseAdapter; restoreConfig?: boolean; preserveSessions?: boolean; preserveBackups?: boolean }
  ): Promise<{ restoredTables: string[]; restoredIndexes: string[]; restoredViews: string[]; restoredVersion: string }> {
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
    const manifestBuf = files.get('backup-manifest.json');
    const manifest = manifestBuf ? (JSON.parse(manifestBuf.toString('utf8')) as { encrypted?: boolean }) : {};
    const rawDumpBuf = files.get('database-dump.json');
    if (!rawDumpBuf) {
      throw new Error('Backup archive is missing database-dump.json');
    }
    const dumpBuf = manifest.encrypted ? this.decryptBytes(rawDumpBuf) : rawDumpBuf;
    const dump = JSON.parse(dumpBuf.toString('utf8')) as BackupDumpFile;
    const db = options?.targetDb ?? this.getDb();

    // Optionally snapshot active sessions and backup registry before wiping/restoring
    let activeSessions: Record<string, unknown>[] = [];
    const sessionsTable = db.table('sessions');
    if (options?.preserveSessions) {
      try {
        activeSessions = await db.dumpTableRows(sessionsTable);
      } catch {
        activeSessions = [];
      }
    }
    let existingBackupRows: Record<string, unknown>[] = [];
    const backupsTable = db.table('backups');
    if (options?.preserveBackups !== false) {
      try {
        existingBackupRows = await db.dumpTableRows(backupsTable);
      } catch {
        existingBackupRows = [];
      }
    }

    // Disable FK checks briefly during full table restore
    if (db.driver === 'mariadb') {
      await db.executeDdl('SET FOREIGN_KEY_CHECKS = 0');
    } else {
      await db.executeDdl('PRAGMA foreign_keys = OFF');
    }

    const restoredTables: string[] = [];
    const expectedIndexNames = new Set<string>();
    const expectedViewNames = new Set<string>();
    const deferredObjectDdls: string[] = [];

    try {
      // Drop any views and tables created after the backup (e.g. from a rolled-back migration)
      const currentViews = await db.listViews();
      for (const v of currentViews) {
        const safeView = validateSafeIdentifier(v.name);
        await db.executeDdl(
          db.driver === 'mariadb' ? `DROP VIEW IF EXISTS \`${safeView}\`` : `DROP VIEW IF EXISTS "${safeView}"`
        );
      }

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

      // Restore table schema + rows for each table in backup, deferring secondary indexes & triggers until rows are loaded
      for (const tbl of dump.metadata.tables) {
        const safe = validateSafeIdentifier(tbl);
        const ddl = dump.schema[tbl];
        if (!ddl) continue;

        for (const idxName of dump.metadata.indexes?.[tbl] || []) {
          if (idxName) expectedIndexNames.add(idxName);
        }

        const statements = splitSqlStatements(ddl);
        const tableStatements: string[] = [];
        const objectStatements: string[] = [];
        for (const stmt of statements) {
          if (/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i.test(stmt)) {
            tableStatements.push(stmt);
          } else {
            objectStatements.push(stmt);
            const idxMatch = stmt.match(
              /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`[]?([a-zA-Z0-9_]+)["`\]]?)\s+ON\b/i
            );
            if (idxMatch?.[1]) {
              expectedIndexNames.add(idxMatch[1]);
            }
          }
        }

        await db.executeDdl(
          db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${safe}\`` : `DROP TABLE IF EXISTS "${safe}"`
        );
        for (const tblStmt of tableStatements) {
          await db.executeDdl(tblStmt);
        }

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

        deferredObjectDdls.push(...objectStatements);
        restoredTables.push(tbl);
      }

      // Restore explicit indexes and triggers after table data is loaded
      for (const objStmt of deferredObjectDdls) {
        await db.executeDdl(objStmt);
      }

      // Restore backed-up views
      for (const view of dump.views || []) {
        const safeView = validateSafeIdentifier(view.name);
        await db.executeDdl(
          db.driver === 'mariadb' ? `DROP VIEW IF EXISTS \`${safeView}\`` : `DROP VIEW IF EXISTS "${safeView}"`
        );
        if (view.sql.trim()) {
          await db.executeDdl(view.sql);
          expectedViewNames.add(safeView);
        }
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

      // Preserve existing backup registry rows so the backup just restored remains visible & verifiable
      if (options?.preserveBackups !== false && existingBackupRows.length > 0) {
        const quoteBackups = db.driver === 'mariadb' ? `\`${backupsTable}\`` : `"${backupsTable}"`;
        for (const b of existingBackupRows) {
          const exists = await db.query<{ backup_id: string }>(
            `SELECT backup_id FROM ${quoteBackups} WHERE backup_id = ? LIMIT 1`,
            [b.backup_id]
          );
          if (exists.rows.length === 0) {
            const cols = Object.keys(b).filter((c) => c !== 'id').map((c) => validateSafeIdentifier(c));
            const colList = cols.map((c) => (db.driver === 'mariadb' ? `\`${c}\`` : `"${c}"`)).join(', ');
            const placeholders = cols.map(() => '?').join(', ');
            await db.query(
              `INSERT INTO ${quoteBackups} (${colList}) VALUES (${placeholders})`,
              cols.map((c) => b[c] ?? null)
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

    // Verify all expected tables, indexes, and views exist in the restored schema
    const actualTableSet = new Set(await db.listTables());
    const missingTables = restoredTables.filter((t) => !actualTableSet.has(t));
    if (missingTables.length > 0) {
      throw new Error(`Backup restoration verification failed: missing table(s): ${missingTables.join(', ')}`);
    }

    const actualIndexes = await db.listIndexes();
    const actualIndexSet = new Set(actualIndexes.map((idx) => idx.name));
    const missingIndexes = Array.from(expectedIndexNames).filter((name) => !actualIndexSet.has(name));
    if (missingIndexes.length > 0) {
      throw new Error(`Backup restoration verification failed: missing index(es): ${missingIndexes.join(', ')}`);
    }

    const actualViewSet = new Set((await db.listViews()).map((v) => v.name));
    const missingViews = Array.from(expectedViewNames).filter((name) => !actualViewSet.has(name));
    if (missingViews.length > 0) {
      throw new Error(`Backup restoration verification failed: missing view(s): ${missingViews.join(', ')}`);
    }

    if (options?.restoreConfig !== false) {
      const rawCfgBuf = files.get('config-snapshot.json');
      if (rawCfgBuf) {
        const cfgBuf = manifest.encrypted ? this.decryptBytes(rawCfgBuf) : rawCfgBuf;
        atomicWriteFile(this.paths.configFile, cfgBuf, 0o600);
      }
    }

    // Restore media/ and plugins/ files if present in complete/category archive
    for (const [entryName, entryBuf] of files.entries()) {
      if (entryName.startsWith('media/') && entryName.length > 6) {
        const dest = resolveConfinedPath(path.join(this.paths.storageDir, 'media'), entryName.slice(6));
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o750 });
        atomicWriteFile(dest, entryBuf, 0o640);
      } else if (entryName.startsWith('plugins/') && entryName.length > 8) {
        const dest = resolveConfinedPath(path.join(this.paths.sharedRoot, 'plugins'), entryName.slice(8));
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o750 });
        atomicWriteFile(dest, entryBuf, 0o640);
      }
    }

    return {
      restoredTables,
      restoredIndexes: Array.from(expectedIndexNames),
      restoredViews: Array.from(expectedViewNames),
      restoredVersion: dump.metadata.version,
    };
  }

  public async verifyBackupById(backupId: string): Promise<{ ok: boolean; error?: string }> {
    const record = await this.getBackupById(backupId);
    if (!record) return { ok: false, error: 'Backup record not found.' };
    const archivePath = resolveConfinedPath(this.paths.backupsDir, record.file_path);
    if (!fs.existsSync(archivePath)) return { ok: false, error: 'Backup archive file missing on disk.' };
    const actualSha = await sha256File(archivePath);
    if (actualSha !== record.checksum_sha256) {
      return { ok: false, error: 'Backup SHA-256 checksum mismatch.' };
    }
    const ok = await this.verifyBackupArchive(archivePath);
    if (!ok) return { ok: false, error: 'Internal backup manifest verification failed.' };
    return { ok: true };
  }

  public getBackupFilePath(record: BackupRecord): string {
    return resolveConfinedPath(this.paths.backupsDir, record.file_path);
  }

  public async setBackupProtected(backupId: string, isProtected: boolean): Promise<BackupRecord | null> {
    const record = await this.getBackupById(backupId);
    if (!record) return null;
    const meta = JSON.parse(record.metadata_json || '{}') as BackupPayloadMetadata;
    meta.isProtected = isProtected;
    const db = this.getDb();
    await db.query(
      `UPDATE ${db.table('backups')} SET metadata_json = ? WHERE backup_id = ?`,
      [JSON.stringify(meta), backupId]
    );
    return this.getBackupById(backupId);
  }

  public async getStorageUsage(): Promise<{ count: number; totalBytes: number; freeBytes: number }> {
    const all = await this.listBackups(100);
    const totalBytes = all.reduce((acc, b) => acc + Number(b.size_bytes || 0), 0);
    const freeBytes = getAvailableDiskBytes(this.paths.backupsDir);
    return { count: all.length, totalBytes, freeBytes };
  }

  public async deleteBackup(backupId: string): Promise<void> {
    const all = await this.listBackups(100);
    const record = all.find((b) => b.backup_id === backupId);
    if (!record) throw new Error(`Backup "${backupId}" not found.`);
    const meta = JSON.parse(record.metadata_json || '{}') as BackupPayloadMetadata;
    if (meta.isProtected) {
      throw new Error('Protected backup cannot be deleted until unprotected.');
    }
    if (all.length <= 1) {
      throw new Error('Cannot delete the only remaining recovery backup.');
    }
    const filePath = resolveConfinedPath(this.paths.backupsDir, record.file_path);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    const db = this.getDb();
    await db.query(`DELETE FROM ${db.table('backups')} WHERE backup_id = ?`, [backupId]);
  }

  public async pruneOldBackups(keepCount: number): Promise<number> {
    const keep = Math.max(2, Math.min(keepCount, 50));
    const all = await this.listBackups(100);
    if (all.length <= keep) return 0;

    const db = this.getDb();
    let removed = 0;
    for (const old of all.slice(keep)) {
      try {
        const meta = JSON.parse(old.metadata_json || '{}') as BackupPayloadMetadata;
        if (meta.isProtected) continue;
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

  private scheduledBackupRunning = false;

  private getBackupSchedulePath(): string {
    return path.join(this.paths.updateStateDir, 'backup-schedule.json');
  }

  public getBackupSchedule(): {
    enabled: boolean;
    frequency: 'hourly' | 'daily' | 'weekly';
    category: BackupCategory;
    encrypt: boolean;
    keepCount: number;
    nextRunAt: string | null;
    lastRunAt: string | null;
    lastBackupId: string | null;
    lastError: string | null;
  } {
    const defaults = {
      enabled: false,
      frequency: 'daily' as const,
      category: 'complete' as BackupCategory,
      encrypt: false,
      keepCount: 7,
      nextRunAt: null as string | null,
      lastRunAt: null as string | null,
      lastBackupId: null as string | null,
      lastError: null as string | null,
    };
    const file = this.getBackupSchedulePath();
    if (!fs.existsSync(file)) return defaults;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { ...defaults, ...parsed };
    } catch {
      return defaults;
    }
  }

  public saveBackupSchedule(patch: Partial<ReturnType<BackupService['getBackupSchedule']>>) {
    const current = this.getBackupSchedule();
    const freq = patch.frequency && ['hourly', 'daily', 'weekly'].includes(patch.frequency) ? patch.frequency : current.frequency;
    const cat = patch.category && ['database', 'config', 'media', 'plugins', 'complete'].includes(patch.category) ? patch.category : current.category;
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
    const nextRunAt =
      patch.nextRunAt !== undefined
        ? patch.nextRunAt
        : enabled && !current.nextRunAt
          ? new Date(Date.now() + (freq === 'hourly' ? 3600_000 : freq === 'weekly' ? 7 * 86400_000 : 86400_000)).toISOString()
          : enabled
            ? current.nextRunAt
            : null;
    const updated = {
      ...current,
      ...patch,
      enabled,
      frequency: freq,
      category: cat,
      keepCount: Math.max(2, Math.min(Number(patch.keepCount ?? current.keepCount) || 7, 50)),
      nextRunAt,
    };
    fs.mkdirSync(path.dirname(this.getBackupSchedulePath()), { recursive: true, mode: 0o750 });
    atomicWriteFile(this.getBackupSchedulePath(), Buffer.from(JSON.stringify(updated, null, 2) + '\n', 'utf8'), 0o640);
    return updated;
  }

  public async runScheduledBackupIfDue(version: string, nowMs = Date.now()): Promise<{ ran: boolean; backupId?: string; error?: string }> {
    if (this.scheduledBackupRunning) return { ran: false };
    const sched = this.getBackupSchedule();
    if (!sched.enabled || !sched.nextRunAt) return { ran: false };
    const dueMs = Date.parse(sched.nextRunAt);
    if (!Number.isFinite(dueMs) || nowMs < dueMs) return { ran: false };

    this.scheduledBackupRunning = true;
    const intervalMs = sched.frequency === 'hourly' ? 3600_000 : sched.frequency === 'weekly' ? 7 * 86400_000 : 86400_000;
    try {
      const backup = await this.createBackup({
        version,
        triggerType: 'scheduled',
        category: sched.category,
        encrypt: sched.encrypt,
        createdBy: 'scheduled-backup',
      });
      await this.pruneOldBackups(sched.keepCount);
      this.saveBackupSchedule({
        lastRunAt: new Date(nowMs).toISOString(),
        lastBackupId: backup.backup_id,
        lastError: null,
        nextRunAt: new Date(nowMs + intervalMs).toISOString(),
      });
      return { ran: true, backupId: backup.backup_id };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.saveBackupSchedule({
        lastError: msg,
        nextRunAt: new Date(nowMs + Math.min(intervalMs, 3600_000)).toISOString(),
      });
      return { ran: false, error: msg };
    } finally {
      this.scheduledBackupRunning = false;
    }
  }
}
