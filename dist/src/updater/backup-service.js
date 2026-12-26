import fs from 'node:fs';
import crypto from 'node:crypto';
import { ZipArchive } from 'archiver';
import yauzl from 'yauzl';
import { validateSafeIdentifier } from '../database/types.js';
import { sha256Buffer, sha256File } from './crypto.js';
import { atomicWriteFile, getAvailableDiskBytes, resolveConfinedPath } from '../utilities/fs-safe.js';
function splitSqlStatements(ddl) {
    const statements = [];
    let current = '';
    let quote = null;
    let inLineComment = false;
    let inBlockComment = false;
    for (let i = 0; i < ddl.length; i++) {
        const ch = ddl[i];
        const next = ddl[i + 1] ?? '';
        if (inLineComment) {
            current += ch;
            if (ch === '\n')
                inLineComment = false;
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
                }
                else {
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
            if (trimmed)
                statements.push(trimmed);
            current = '';
            continue;
        }
        current += ch;
    }
    const tail = current.trim();
    if (tail)
        statements.push(tail);
    return statements;
}
/**
 * Pure Node.js backup & restore service (does not require mysqldump or mariadb-dump binaries).
 * Archives complete database schema DDL (tables, indexes, triggers, views), parameterized table rows,
 * configuration snapshot, active release metadata, and SHA-256 checksum verification inside private storage.
 */
export class BackupService {
    paths;
    getDb;
    constructor(paths, getDb) {
        this.paths = paths;
        this.getDb = getDb;
    }
    async createBackup(params) {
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
        const allViews = await db.listViews();
        const schema = {};
        const indexes = {};
        const data = {};
        const rowCounts = {};
        for (const tbl of allTables) {
            schema[tbl] = await db.exportSchemaDdl(tbl);
            const tblIndexes = await db.listIndexes(tbl);
            indexes[tbl] = tblIndexes.map((idx) => idx.name);
            const rows = await db.dumpTableRows(tbl);
            data[tbl] = rows;
            rowCounts[tbl] = rows.length;
        }
        const metadata = {
            backupId,
            version: params.version,
            driver: db.driver,
            tablePrefix: db.prefix,
            tables: allTables,
            indexes,
            views: allViews.map((v) => v.name),
            rowCounts,
            createdAt,
            createdBy: params.createdBy || null,
            releaseReference: params.version,
            hasConfigSnapshot: fs.existsSync(this.paths.configFile),
        };
        const dumpPayload = { metadata, schema, views: allViews, data };
        const dumpBytes = Buffer.from(JSON.stringify(dumpPayload), 'utf8');
        const dumpChecksum = sha256Buffer(dumpBytes);
        let configBytes = null;
        if (fs.existsSync(this.paths.configFile)) {
            configBytes = fs.readFileSync(this.paths.configFile);
        }
        const manifestBytes = Buffer.from(JSON.stringify({
            backupId,
            version: params.version,
            createdAt,
            files: {
                'database-dump.json': dumpChecksum,
                ...(configBytes ? { 'config-snapshot.json': sha256Buffer(configBytes) } : {}),
            },
        }, null, 2), 'utf8');
        fs.mkdirSync(this.paths.backupsDir, { recursive: true, mode: 0o750 });
        await new Promise((resolve, reject) => {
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
        await db.query(`INSERT INTO ${db.table('backups')}
        (backup_id, version, trigger_type, file_path, checksum_sha256, size_bytes, status, verified, metadata_json, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ready', 1, ?, ?, ?)`, [
            backupId,
            params.version,
            params.triggerType,
            fileName,
            checksum,
            stat.size,
            JSON.stringify(metadata),
            params.createdBy || null,
            createdAt,
        ]);
        const res = await db.query(`SELECT * FROM ${db.table('backups')} WHERE backup_id = ? LIMIT 1`, [backupId]);
        return res.rows[0];
    }
    async listBackups(limit = 30) {
        const db = this.getDb();
        const safeLimit = Math.max(1, Math.min(limit, 100));
        const res = await db.query(`SELECT * FROM ${db.table('backups')} ORDER BY created_at DESC, id DESC LIMIT ${safeLimit}`);
        return res.rows;
    }
    async getBackupById(backupId) {
        const db = this.getDb();
        const res = await db.query(`SELECT * FROM ${db.table('backups')} WHERE backup_id = ? LIMIT 1`, [backupId]);
        return res.rows[0] || null;
    }
    readArchiveEntries(archivePath) {
        return new Promise((resolve, reject) => {
            const files = new Map();
            yauzl.open(archivePath, { lazyEntries: true }, (err, zip) => {
                if (err || !zip)
                    return reject(err || new Error('Failed to open backup ZIP'));
                zip.on('error', reject);
                zip.on('entry', (entry) => {
                    zip.openReadStream(entry, (sErr, stream) => {
                        if (sErr || !stream)
                            return reject(sErr || new Error('Stream error'));
                        const chunks = [];
                        stream.on('data', (c) => chunks.push(c));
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
    async verifyBackupArchive(archivePath) {
        try {
            const files = await this.readArchiveEntries(archivePath);
            const manifestBuf = files.get('backup-manifest.json');
            const dumpBuf = files.get('database-dump.json');
            if (!manifestBuf || !dumpBuf)
                return false;
            const manifest = JSON.parse(manifestBuf.toString('utf8'));
            if (sha256Buffer(dumpBuf) !== manifest.files['database-dump.json'])
                return false;
            const configBuf = files.get('config-snapshot.json');
            if (manifest.files['config-snapshot.json'] && (!configBuf || sha256Buffer(configBuf) !== manifest.files['config-snapshot.json'])) {
                return false;
            }
            return true;
        }
        catch {
            return false;
        }
    }
    /**
     * Restores a verified backup archive into the target database (used for rollback and recovery).
     * Preserves active session rows if preserveSessions=true so the operator stays authenticated.
     */
    async restoreBackup(backupId, options) {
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
        const dump = JSON.parse(dumpBuf.toString('utf8'));
        const db = options?.targetDb ?? this.getDb();
        // Optionally snapshot active sessions before wiping/restoring
        let activeSessions = [];
        const sessionsTable = db.table('sessions');
        if (options?.preserveSessions) {
            try {
                activeSessions = await db.dumpTableRows(sessionsTable);
            }
            catch {
                activeSessions = [];
            }
        }
        // Disable FK checks briefly during full table restore
        if (db.driver === 'mariadb') {
            await db.executeDdl('SET FOREIGN_KEY_CHECKS = 0');
        }
        else {
            await db.executeDdl('PRAGMA foreign_keys = OFF');
        }
        const restoredTables = [];
        const expectedIndexNames = new Set();
        const expectedViewNames = new Set();
        const deferredObjectDdls = [];
        try {
            // Drop any views and tables created after the backup (e.g. from a rolled-back migration)
            const currentViews = await db.listViews();
            for (const v of currentViews) {
                const safeView = validateSafeIdentifier(v.name);
                await db.executeDdl(db.driver === 'mariadb' ? `DROP VIEW IF EXISTS \`${safeView}\`` : `DROP VIEW IF EXISTS "${safeView}"`);
            }
            const currentTables = await db.listTables();
            const backupTableSet = new Set(dump.metadata.tables);
            for (const cur of currentTables) {
                if (!backupTableSet.has(cur)) {
                    const safe = validateSafeIdentifier(cur);
                    await db.executeDdl(db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${safe}\`` : `DROP TABLE IF EXISTS "${safe}"`);
                }
            }
            // Restore table schema + rows for each table in backup, deferring secondary indexes & triggers until rows are loaded
            for (const tbl of dump.metadata.tables) {
                const safe = validateSafeIdentifier(tbl);
                const ddl = dump.schema[tbl];
                if (!ddl)
                    continue;
                for (const idxName of dump.metadata.indexes?.[tbl] || []) {
                    if (idxName)
                        expectedIndexNames.add(idxName);
                }
                const statements = splitSqlStatements(ddl);
                const tableStatements = [];
                const objectStatements = [];
                for (const stmt of statements) {
                    if (/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i.test(stmt)) {
                        tableStatements.push(stmt);
                    }
                    else {
                        objectStatements.push(stmt);
                        const idxMatch = stmt.match(/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`[]?([a-zA-Z0-9_]+)["`\]]?)\s+ON\b/i);
                        if (idxMatch?.[1]) {
                            expectedIndexNames.add(idxMatch[1]);
                        }
                    }
                }
                await db.executeDdl(db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${safe}\`` : `DROP TABLE IF EXISTS "${safe}"`);
                for (const tblStmt of tableStatements) {
                    await db.executeDdl(tblStmt);
                }
                const rows = dump.data[tbl] || [];
                if (rows.length > 0) {
                    const cols = Object.keys(rows[0]);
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
                await db.executeDdl(db.driver === 'mariadb' ? `DROP VIEW IF EXISTS \`${safeView}\`` : `DROP VIEW IF EXISTS "${safeView}"`);
                if (view.sql.trim()) {
                    await db.executeDdl(view.sql);
                    expectedViewNames.add(safeView);
                }
            }
            // Re-insert preserved sessions so Super Admin isn't logged out unexpectedly during UI rollback
            if (options?.preserveSessions && activeSessions.length > 0) {
                const quoteSessions = db.driver === 'mariadb' ? `\`${sessionsTable}\`` : `"${sessionsTable}"`;
                for (const s of activeSessions) {
                    const exists = await db.query(`SELECT id FROM ${quoteSessions} WHERE id = ? LIMIT 1`, [s.id]);
                    if (exists.rows.length === 0) {
                        const cols = Object.keys(s).map((c) => validateSafeIdentifier(c));
                        const colList = cols.map((c) => (db.driver === 'mariadb' ? `\`${c}\`` : `"${c}"`)).join(', ');
                        const placeholders = cols.map(() => '?').join(', ');
                        await db.query(`INSERT INTO ${quoteSessions} (${colList}) VALUES (${placeholders})`, cols.map((c) => s[c] ?? null));
                    }
                }
            }
        }
        finally {
            if (db.driver === 'mariadb') {
                await db.executeDdl('SET FOREIGN_KEY_CHECKS = 1');
            }
            else {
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
            const cfgBuf = files.get('config-snapshot.json');
            if (cfgBuf) {
                atomicWriteFile(this.paths.configFile, cfgBuf, 0o600);
            }
        }
        return {
            restoredTables,
            restoredIndexes: Array.from(expectedIndexNames),
            restoredViews: Array.from(expectedViewNames),
            restoredVersion: dump.metadata.version,
        };
    }
    async pruneOldBackups(keepCount) {
        const keep = Math.max(2, Math.min(keepCount, 50));
        const all = await this.listBackups(100);
        if (all.length <= keep)
            return 0;
        const db = this.getDb();
        let removed = 0;
        for (const old of all.slice(keep)) {
            try {
                const filePath = resolveConfinedPath(this.paths.backupsDir, old.file_path);
                if (fs.existsSync(filePath))
                    fs.unlinkSync(filePath);
                await db.query(`DELETE FROM ${db.table('backups')} WHERE backup_id = ?`, [old.backup_id]);
                removed++;
            }
            catch {
                // Ignore single delete error
            }
        }
        return removed;
    }
}
