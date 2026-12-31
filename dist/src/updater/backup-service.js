import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { ZipArchive } from 'archiver';
import yauzl from 'yauzl';
import { validateSafeIdentifier } from '../database/types.js';
import { sha256Buffer, sha256File } from './crypto.js';
import { atomicWriteFile, getAvailableDiskBytes, resolveConfinedPath } from '../utilities/fs-safe.js';
import { decryptBhe1Buffer, decryptFileStreaming, encryptBhe1Buffer, encryptFileStreaming, sha256Stream, streamToFileWithSha256, } from './backup-crypto.js';
import { decodeDbValue, encodeDbValue, splitSqlStatements } from './backup-codec.js';
const DEFAULT_BACKUP_BATCH_SIZE = Math.max(100, Math.min(Number(process.env.BH_BACKUP_BATCH_SIZE || 500) || 500, 10000));
const DEFAULT_RESTORE_BATCH_SIZE = Math.max(50, Math.min(Number(process.env.BH_RESTORE_BATCH_SIZE || 250) || 250, 2000));
const MIN_FREE_DISK_BYTES = 32 * 1024 * 1024;
function writeLineBackpressure(stream, line) {
    if (stream.write(line))
        return Promise.resolve();
    return new Promise((resolve, reject) => {
        const onDrain = () => {
            cleanup();
            resolve();
        };
        const onError = (err) => {
            cleanup();
            reject(err);
        };
        const cleanup = () => {
            stream.off('drain', onDrain);
            stream.off('error', onError);
        };
        stream.once('drain', onDrain);
        stream.once('error', onError);
    });
}
function getBackupTempDir(updateStateDir) {
    const dir = path.join(updateStateDir, 'tmp');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}
/**
 * Pure Node.js streaming backup & restore engine (format v2.0 NDJSON + chunked AES-256-GCM BHE2).
 *
 * - Never loads complete large tables into memory.
 * - Never serializes an entire database into one in-memory JSON string.
 * - Never buffers entire ZIP archives in memory during encryption, verification, or extraction.
 * - Maintains full backward compatibility with legacy v1.0 database-dump.json and BHE1 archives.
 * - Preserves all Phase 5.5B recovery locks, durable journals, and post-mutation checkpoints.
 * - Zero dependency on mysqldump or mariadb-dump.
 */
export class BackupService {
    paths;
    getDb;
    lastProgress = null;
    activeBackupLock = false;
    scheduledBackupRunning = false;
    constructor(paths, getDb) {
        this.paths = paths;
        this.getDb = getDb;
    }
    getEncryptionKeyPath() {
        return path.join(this.paths.configDir, 'backup-key.hex');
    }
    hasEncryptionKey() {
        const envHex = process.env.BH_BACKUP_ENCRYPTION_KEY?.trim();
        if (envHex && /^[a-f0-9]{64}$/i.test(envHex))
            return true;
        const keyPath = this.getEncryptionKeyPath();
        if (!fs.existsSync(keyPath))
            return false;
        try {
            const hex = fs.readFileSync(keyPath, 'utf8').trim();
            return /^[a-f0-9]{64}$/i.test(hex);
        }
        catch {
            return false;
        }
    }
    getOrCreateEncryptionKey() {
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
    getExistingEncryptionKey() {
        if (!this.hasEncryptionKey()) {
            throw new Error('Backup encryption key is missing. Cannot decrypt encrypted backup.');
        }
        return this.getOrCreateEncryptionKey();
    }
    encryptBytes(plain) {
        return encryptBhe1Buffer(plain, this.getOrCreateEncryptionKey());
    }
    decryptBytes(payload) {
        return decryptBhe1Buffer(payload, this.getExistingEncryptionKey());
    }
    getProgressPath() {
        return path.join(this.paths.updateStateDir, 'operation-progress.json');
    }
    getOperationProgress() {
        if (this.lastProgress)
            return this.lastProgress;
        const p = this.getProgressPath();
        if (!fs.existsSync(p))
            return null;
        try {
            const state = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (state.status === 'running' && !this.activeBackupLock) {
                let lockLive = false;
                const lockPath = this.getRestoreLockPath();
                if (fs.existsSync(lockPath)) {
                    try {
                        const lk = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
                        if (lk.pid) {
                            process.kill(lk.pid, 0);
                            lockLive = true;
                        }
                    }
                    catch {
                        lockLive = false;
                    }
                }
                if (!lockLive) {
                    return {
                        ...state,
                        status: 'failed',
                        phase: 'Failed',
                        error: 'Previous operation was interrupted before completion.',
                        updatedAt: new Date().toISOString(),
                    };
                }
            }
            return state;
        }
        catch {
            return null;
        }
    }
    updateProgress(base, patch, persist = true) {
        const now = Date.now();
        const processed = patch.processedRows ?? 0;
        const total = patch.totalRows ?? null;
        const percent = patch.status === 'completed'
            ? 100
            : total !== null && total > 0
                ? Math.min(99, Math.max(0, Math.floor((processed / total) * 100)))
                : null;
        const state = {
            operation: base.operation,
            opId: base.opId,
            phase: patch.phase,
            status: patch.status,
            currentTable: patch.currentTable ?? null,
            processedRows: processed,
            totalRows: total,
            percent,
            startedAt: base.startedAt,
            elapsedMs: Math.max(0, now - base.startMs),
            updatedAt: new Date(now).toISOString(),
            error: patch.error ?? null,
        };
        this.lastProgress = state;
        if (persist) {
            try {
                fs.mkdirSync(path.dirname(this.getProgressPath()), { recursive: true, mode: 0o750 });
                atomicWriteFile(this.getProgressPath(), Buffer.from(JSON.stringify(state) + '\n'), 0o600);
            }
            catch {
                // Never fail backup/restore solely because progress snapshot write failed
            }
        }
    }
    cleanupStaleTempFiles() {
        const tmpDir = path.join(this.paths.updateStateDir, 'tmp');
        if (!fs.existsSync(tmpDir))
            return 0;
        let removed = 0;
        for (const ent of fs.readdirSync(tmpDir, { withFileTypes: true })) {
            const full = path.join(tmpDir, ent.name);
            try {
                fs.rmSync(full, { recursive: true, force: true });
                removed++;
            }
            catch {
                // Ignore single entry cleanup error
            }
        }
        return removed;
    }
    collectDirectoryFiles(baseDir, zipPrefix) {
        const out = [];
        if (!fs.existsSync(baseDir))
            return out;
        const walk = (dir, rel) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.isSymbolicLink())
                    continue;
                if (entry.name === 'node_modules' || entry.name === '.git')
                    continue;
                const full = path.join(dir, entry.name);
                const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    walk(full, nextRel);
                }
                else if (entry.isFile()) {
                    out.push({ zipPath: `${zipPrefix}/${nextRel}`, diskPath: full });
                }
            }
        };
        walk(baseDir, '');
        return out;
    }
    checkFreeDisk(targetDir, label) {
        const minBytes = Number(process.env.BH_BACKUP_TEST_TMP_MIN_BYTES || MIN_FREE_DISK_BYTES) || MIN_FREE_DISK_BYTES;
        const freeBytes = getAvailableDiskBytes(targetDir);
        if (freeBytes >= 0 && freeBytes < minBytes) {
            throw new Error(`Insufficient disk space for ${label} (available ${freeBytes} bytes, minimum ${minBytes} bytes required).`);
        }
    }
    async streamTableBatches(db, tableName, batchSize, onBatch) {
        if (typeof db.streamTableRows === 'function') {
            return await db.streamTableRows(tableName, batchSize, onBatch);
        }
        const rows = await db.dumpTableRows(tableName);
        for (let i = 0; i < rows.length; i += batchSize) {
            await onBatch(rows.slice(i, i + batchSize));
        }
        return rows.length;
    }
    async executeBatchInsert(db, quoteTbl, safeCols, rawRows) {
        if (rawRows.length === 0 || safeCols.length === 0)
            return;
        const colList = safeCols.map((c) => (db.driver === 'mariadb' ? `\`${c}\`` : `"${c}"`)).join(', ');
        const maxParams = db.driver === 'mariadb' ? 16000 : 900;
        const maxRowsPerStmt = Math.max(1, Math.min(DEFAULT_RESTORE_BATCH_SIZE, Math.floor(maxParams / safeCols.length)));
        const singlePlaceholder = `(${safeCols.map(() => '?').join(', ')})`;
        for (let offset = 0; offset < rawRows.length; offset += maxRowsPerStmt) {
            const slice = rawRows.slice(offset, offset + maxRowsPerStmt);
            const placeholders = new Array(slice.length).fill(singlePlaceholder).join(', ');
            const values = new Array(slice.length * safeCols.length);
            let k = 0;
            for (let r = 0; r < slice.length; r++) {
                const row = slice[r];
                for (let c = 0; c < safeCols.length; c++) {
                    values[k++] = decodeDbValue(row[c]);
                }
            }
            await db.query(`INSERT INTO ${quoteTbl} (${colList}) VALUES ${placeholders}`, values);
        }
    }
    async createBackup(params) {
        if (params.simulateFailure) {
            throw new Error('Simulated backup failure: backup archive could not be created.');
        }
        if (this.activeBackupLock) {
            throw new Error('Another backup operation is already running. Please wait for it to finish.');
        }
        this.checkFreeDisk(this.paths.backupsDir, 'backup creation');
        this.cleanupStaleTempFiles();
        const tmpDir = getBackupTempDir(this.paths.updateStateDir);
        this.checkFreeDisk(tmpDir, 'temporary backup staging');
        this.activeBackupLock = true;
        const category = params.category || 'complete';
        const includeDb = category === 'database' || category === 'complete';
        const includeConfig = category === 'config' || category === 'complete' || category === 'database';
        const includeMedia = category === 'media' || category === 'complete';
        const includePlugins = category === 'plugins' || category === 'complete';
        const encrypt = Boolean(params.encrypt);
        const db = this.getDb();
        const backupId = `bkp_${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}_${crypto.randomBytes(4).toString('hex')}`;
        const fileName = `${backupId}.zip`;
        const archivePath = resolveConfinedPath(this.paths.backupsDir, fileName);
        const archiveTmpPath = `${archivePath}.tmp`;
        const ndjsonTmpPath = path.join(tmpDir, `${backupId}.ndjson`);
        const ndjsonEncTmpPath = path.join(tmpDir, `${backupId}.ndjson.enc`);
        const cfgEncTmpPath = path.join(tmpDir, `${backupId}.cfg.enc`);
        const createdAt = new Date().toISOString();
        const startMs = Date.now();
        const progBase = { operation: 'backup', opId: backupId, startedAt: createdAt, startMs };
        let lastProgPersistMs = 0;
        const emitProgress = (phase, status, currentTable, processedRows, totalRows, force = false, error) => {
            const now = Date.now();
            const persist = force || status !== 'running' || now - lastProgPersistMs >= 400;
            if (persist)
                lastProgPersistMs = now;
            this.updateProgress(progBase, { phase, status, currentTable, processedRows, totalRows, error }, persist);
            if (params.onProgress && this.lastProgress)
                params.onProgress(this.lastProgress);
        };
        try {
            emitProgress('Preparing backup', 'running', null, 0, null, true);
            if (params.onStage)
                await params.onStage('preparing', { backupId, category });
            const indexes = {};
            const rowCounts = {};
            const tableChecksums = {};
            let allTables = [];
            let allViews = [];
            let totalRows = 0;
            let estimatedTotalRows = null;
            let dumpChecksum = '';
            if (includeDb) {
                if (typeof db.withConsistentSnapshot !== 'function') {
                    throw new Error('Database adapter does not implement dedicated-connection withConsistentSnapshot().');
                }
                // ALL table discovery, row counting, schema DDL, index/view listing, and streaming reads
                // execute strictly inside a single dedicated consistent snapshot connection.
                // Snapshot creation failures propagate loudly (never silently ignored).
                await db.withConsistentSnapshot(async (snapDb) => {
                    allTables = await snapDb.listTables();
                    allViews = await snapDb.listViews();
                    if (allTables.length > 0) {
                        let sum = 0;
                        let okCount = true;
                        for (const tbl of allTables) {
                            try {
                                const safe = validateSafeIdentifier(tbl);
                                const qt = snapDb.driver === 'mariadb' ? `\`${safe}\`` : `"${safe}"`;
                                const cRes = await snapDb.query(`SELECT COUNT(*) AS cnt FROM ${qt}`);
                                sum += Number(cRes.rows[0]?.cnt || 0);
                            }
                            catch {
                                okCount = false;
                                break;
                            }
                        }
                        if (okCount)
                            estimatedTotalRows = sum;
                    }
                    emitProgress('Reading database', 'running', null, 0, estimatedTotalRows, true);
                    if (params.onStage)
                        await params.onStage('streaming_db', { tableCount: allTables.length });
                    const ndjsonStream = fs.createWriteStream(ndjsonTmpPath, { mode: 0o600, highWaterMark: 64 * 1024 });
                    const ndjsonHash = crypto.createHash('sha256');
                    const writeNdjson = async (obj) => {
                        const line = JSON.stringify(obj) + '\n';
                        ndjsonHash.update(line);
                        await writeLineBackpressure(ndjsonStream, line);
                    };
                    const streamFinished = new Promise((resolve, reject) => {
                        ndjsonStream.once('finish', () => resolve());
                        ndjsonStream.once('error', reject);
                    });
                    try {
                        for (const tbl of allTables) {
                            const safe = validateSafeIdentifier(tbl);
                            const ddl = await snapDb.exportSchemaDdl(safe);
                            const tblIndexes = await snapDb.listIndexes(safe);
                            const idxNames = tblIndexes.map((idx) => idx.name);
                            indexes[safe] = idxNames;
                            await writeNdjson({ type: 'table_start', name: safe, ddl, indexes: idxNames });
                            const tblHash = crypto.createHash('sha256');
                            let tblRows = 0;
                            let cols = null;
                            await this.streamTableBatches(snapDb, safe, DEFAULT_BACKUP_BATCH_SIZE, async (batch) => {
                                if (batch.length === 0)
                                    return;
                                if (!cols) {
                                    cols = Object.keys(batch[0]).map((c) => validateSafeIdentifier(c));
                                }
                                const encodedRows = new Array(batch.length);
                                for (let i = 0; i < batch.length; i++) {
                                    const r = batch[i];
                                    const vals = new Array(cols.length);
                                    for (let c = 0; c < cols.length; c++) {
                                        vals[c] = encodeDbValue(r[cols[c]]);
                                    }
                                    encodedRows[i] = vals;
                                }
                                const lineObj = { type: 'rows', table: safe, cols, rows: encodedRows };
                                const line = JSON.stringify(lineObj) + '\n';
                                tblHash.update(line);
                                ndjsonHash.update(line);
                                await writeLineBackpressure(ndjsonStream, line);
                                tblRows += batch.length;
                                totalRows += batch.length;
                                emitProgress('Processing tables', 'running', safe, totalRows, estimatedTotalRows);
                            });
                            const tblSha = tblHash.digest('hex');
                            rowCounts[safe] = tblRows;
                            tableChecksums[safe] = tblSha;
                            await writeNdjson({ type: 'table_end', name: safe, rowCount: tblRows, sha256: tblSha });
                        }
                        for (const v of allViews) {
                            await writeNdjson({ type: 'view', name: validateSafeIdentifier(v.name), sql: v.sql });
                        }
                        await writeNdjson({ type: 'end', totalRows, totalTables: allTables.length });
                    }
                    finally {
                        ndjsonStream.end();
                    }
                    await streamFinished;
                    dumpChecksum = ndjsonHash.digest('hex');
                });
            }
            else {
                const emptyEnd = JSON.stringify({ type: 'end', totalRows: 0, totalTables: 0 }) + '\n';
                fs.writeFileSync(ndjsonTmpPath, emptyEnd, { mode: 0o600 });
                dumpChecksum = sha256Buffer(Buffer.from(emptyEnd, 'utf8'));
            }
            let dumpPathForZip = ndjsonTmpPath;
            if (encrypt) {
                emitProgress('Encrypting', 'running', null, totalRows, estimatedTotalRows, true);
                if (params.onStage)
                    await params.onStage('encrypting', { backupId });
                const key = this.getOrCreateEncryptionKey();
                const encInfo = await encryptFileStreaming(ndjsonTmpPath, ndjsonEncTmpPath, key);
                dumpPathForZip = ndjsonEncTmpPath;
                dumpChecksum = encInfo.sha256;
                try {
                    fs.unlinkSync(ndjsonTmpPath);
                }
                catch { }
            }
            emitProgress('Processing files', 'running', null, totalRows, estimatedTotalRows, true);
            const mediaFiles = includeMedia ? this.collectDirectoryFiles(path.join(this.paths.storageDir, 'media'), 'media') : [];
            const pluginFiles = includePlugins ? this.collectDirectoryFiles(path.join(this.paths.sharedRoot, 'plugins'), 'plugins') : [];
            let configPathForZip = null;
            let configChecksum = null;
            const hasConfigSnapshot = includeConfig && fs.existsSync(this.paths.configFile);
            if (hasConfigSnapshot) {
                if (encrypt) {
                    const encCfg = await encryptFileStreaming(this.paths.configFile, cfgEncTmpPath, this.getOrCreateEncryptionKey());
                    configPathForZip = cfgEncTmpPath;
                    configChecksum = encCfg.sha256;
                }
                else {
                    configPathForZip = this.paths.configFile;
                    configChecksum = await sha256File(this.paths.configFile);
                }
            }
            const metadata = {
                formatVersion: '2.0',
                backupId,
                version: params.version,
                driver: db.driver,
                tablePrefix: db.prefix,
                category,
                encrypted: encrypt,
                encryptionAlgorithm: encrypt ? 'aes-256-gcm-chunked-v2' : undefined,
                isProtected: Boolean(params.isProtected),
                tables: allTables,
                indexes,
                views: allViews.map((v) => v.name),
                rowCounts,
                tableChecksums,
                totalRows,
                createdAt,
                createdBy: params.createdBy || null,
                releaseReference: params.version,
                hasConfigSnapshot,
                mediaFileCount: mediaFiles.length,
                pluginFileCount: pluginFiles.length,
            };
            const manifestObj = {
                ...metadata,
                files: {
                    'database-stream.ndjson': dumpChecksum,
                    ...(configPathForZip && configChecksum ? { 'config-snapshot.json': configChecksum } : {}),
                },
            };
            const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), 'utf8');
            emitProgress('Compressing', 'running', null, totalRows, estimatedTotalRows, true);
            if (params.onStage)
                await params.onStage('archiving', { backupId, totalRows });
            fs.mkdirSync(this.paths.backupsDir, { recursive: true, mode: 0o750 });
            await new Promise((resolve, reject) => {
                const output = fs.createWriteStream(archiveTmpPath, { mode: 0o600 });
                const archive = new ZipArchive({ zlib: { level: 6 } });
                output.once('close', () => resolve());
                output.once('error', reject);
                archive.on('error', reject);
                archive.pipe(output);
                archive.append(manifestBytes, { name: 'backup-manifest.json' });
                archive.file(dumpPathForZip, { name: 'database-stream.ndjson' });
                if (configPathForZip) {
                    archive.file(configPathForZip, { name: 'config-snapshot.json' });
                }
                for (const mf of mediaFiles) {
                    archive.file(mf.diskPath, { name: mf.zipPath });
                }
                for (const pf of pluginFiles) {
                    archive.file(pf.diskPath, { name: pf.zipPath });
                }
                void archive.finalize();
            });
            // Clean staged temp files before verification
            try {
                fs.unlinkSync(ndjsonTmpPath);
            }
            catch { }
            try {
                fs.unlinkSync(ndjsonEncTmpPath);
            }
            catch { }
            try {
                fs.unlinkSync(cfgEncTmpPath);
            }
            catch { }
            emitProgress('Verifying', 'running', null, totalRows, estimatedTotalRows, true);
            if (params.onStage)
                await params.onStage('verifying', { backupId });
            const verified = await this.verifyBackupArchive(archiveTmpPath);
            if (!verified) {
                try {
                    fs.unlinkSync(archiveTmpPath);
                }
                catch { }
                throw new Error('Backup integrity verification failed immediately after archive creation.');
            }
            // Atomic promotion: interrupted backups never appear at the final filename
            fs.renameSync(archiveTmpPath, archivePath);
            const stat = fs.statSync(archivePath);
            const checksum = await sha256File(archivePath);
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
            emitProgress('Completed', 'completed', null, totalRows, totalRows, true);
            const res = await db.query(`SELECT * FROM ${db.table('backups')} WHERE backup_id = ? LIMIT 1`, [backupId]);
            return res.rows[0];
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitProgress('Failed', 'failed', null, 0, null, true, msg);
            try {
                fs.unlinkSync(archiveTmpPath);
            }
            catch { }
            try {
                fs.unlinkSync(ndjsonTmpPath);
            }
            catch { }
            try {
                fs.unlinkSync(ndjsonEncTmpPath);
            }
            catch { }
            try {
                fs.unlinkSync(cfgEncTmpPath);
            }
            catch { }
            throw err;
        }
        finally {
            this.activeBackupLock = false;
        }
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
    /**
     * Streaming archive integrity verification (zero full-archive memory buffering).
     * Supports both v2.0 (`database-stream.ndjson`) and legacy v1.0 (`database-dump.json`).
     */
    verifyBackupArchive(archivePath) {
        return new Promise((resolve) => {
            if (!fs.existsSync(archivePath))
                return resolve(false);
            let settled = false;
            const done = (ok) => {
                if (!settled) {
                    settled = true;
                    resolve(ok);
                }
            };
            yauzl.open(archivePath, { lazyEntries: true }, (err, zip) => {
                if (err || !zip)
                    return done(false);
                const hashes = new Map();
                let manifest = null;
                let failed = false;
                zip.on('error', () => done(false));
                zip.on('entry', (entry) => {
                    if (failed)
                        return;
                    if (entry.fileName.endsWith('/')) {
                        zip.readEntry();
                        return;
                    }
                    zip.openReadStream(entry, (sErr, stream) => {
                        if (sErr || !stream) {
                            failed = true;
                            zip.close();
                            return done(false);
                        }
                        if (entry.fileName === 'backup-manifest.json') {
                            const chunks = [];
                            stream.on('data', (c) => chunks.push(c));
                            stream.on('error', () => { failed = true; zip.close(); done(false); });
                            stream.on('end', () => {
                                try {
                                    manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                                }
                                catch {
                                    failed = true;
                                    zip.close();
                                    return done(false);
                                }
                                zip.readEntry();
                            });
                        }
                        else if (entry.fileName === 'database-stream.ndjson' ||
                            entry.fileName === 'database-dump.json' ||
                            entry.fileName === 'config-snapshot.json') {
                            sha256Stream(stream)
                                .then(({ sha256 }) => {
                                hashes.set(entry.fileName, sha256);
                                zip.readEntry();
                            })
                                .catch(() => {
                                failed = true;
                                zip.close();
                                done(false);
                            });
                        }
                        else {
                            // Drain entry stream to detect corrupt deflate blocks without buffering
                            stream.on('error', () => { failed = true; zip.close(); done(false); });
                            stream.on('end', () => zip.readEntry());
                            stream.resume();
                        }
                    });
                });
                zip.on('end', () => {
                    if (failed || !manifest || !manifest.files)
                        return done(false);
                    const v2Key = 'database-stream.ndjson';
                    const v1Key = 'database-dump.json';
                    const dbKey = manifest.files[v2Key] ? v2Key : manifest.files[v1Key] ? v1Key : null;
                    if (!dbKey)
                        return done(false);
                    if (hashes.get(dbKey) !== manifest.files[dbKey])
                        return done(false);
                    if (manifest.files['config-snapshot.json'] && hashes.get('config-snapshot.json') !== manifest.files['config-snapshot.json']) {
                        return done(false);
                    }
                    done(true);
                });
                zip.readEntry();
            });
        });
    }
    extractArchiveToStaging(archivePath, stagingDir) {
        return new Promise((resolve, reject) => {
            yauzl.open(archivePath, { lazyEntries: true }, (err, zip) => {
                if (err || !zip)
                    return reject(err || new Error('Failed to open backup archive.'));
                let manifest = null;
                let dbEntryName = null;
                let dbEntryPath = null;
                let configPath = null;
                const mediaFiles = [];
                const pluginFiles = [];
                const hashes = new Map();
                let aborted = false;
                const fail = (e) => {
                    if (aborted)
                        return;
                    aborted = true;
                    try {
                        zip.close();
                    }
                    catch { }
                    reject(e instanceof Error ? e : new Error(String(e)));
                };
                zip.on('error', fail);
                zip.on('entry', (entry) => {
                    if (aborted)
                        return;
                    if (entry.fileName.endsWith('/')) {
                        zip.readEntry();
                        return;
                    }
                    const name = entry.fileName.replace(/\\/g, '/');
                    if (name.includes('..') || path.isAbsolute(name)) {
                        return fail(new Error(`Unsafe path inside backup archive: ${name}`));
                    }
                    zip.openReadStream(entry, (sErr, stream) => {
                        if (sErr || !stream)
                            return fail(sErr || new Error('Archive stream error.'));
                        if (name === 'backup-manifest.json') {
                            const chunks = [];
                            stream.on('data', (c) => chunks.push(c));
                            stream.on('error', fail);
                            stream.on('end', () => {
                                try {
                                    manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                                }
                                catch (parseErr) {
                                    return fail(parseErr);
                                }
                                zip.readEntry();
                            });
                            return;
                        }
                        const dest = resolveConfinedPath(stagingDir, name);
                        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
                        streamToFileWithSha256(stream, dest, 0o600)
                            .then(({ sha256 }) => {
                            hashes.set(name, sha256);
                            if (name === 'database-stream.ndjson' || name === 'database-dump.json') {
                                dbEntryName = name;
                                dbEntryPath = dest;
                            }
                            else if (name === 'config-snapshot.json') {
                                configPath = dest;
                            }
                            else if (name.startsWith('media/') && name.length > 6) {
                                mediaFiles.push({ relPath: name.slice(6), stagedPath: dest });
                            }
                            else if (name.startsWith('plugins/') && name.length > 8) {
                                pluginFiles.push({ relPath: name.slice(8), stagedPath: dest });
                            }
                            zip.readEntry();
                        })
                            .catch(fail);
                    });
                });
                zip.on('end', () => {
                    if (aborted)
                        return;
                    if (!manifest || !manifest.files)
                        return fail(new Error('Backup archive missing valid backup-manifest.json.'));
                    if (!dbEntryName || !dbEntryPath)
                        return fail(new Error('Backup archive missing database payload.'));
                    if (manifest.files[dbEntryName] && hashes.get(dbEntryName) !== manifest.files[dbEntryName]) {
                        return fail(new Error('Database payload SHA-256 checksum mismatch.'));
                    }
                    if (manifest.files['config-snapshot.json'] && (!configPath || hashes.get('config-snapshot.json') !== manifest.files['config-snapshot.json'])) {
                        return fail(new Error('Configuration snapshot SHA-256 checksum mismatch.'));
                    }
                    resolve({ manifest, dbEntryName, dbEntryPath, configPath, mediaFiles, pluginFiles });
                });
                zip.readEntry();
            });
        });
    }
    getRestoreJournalPath() {
        return path.join(this.paths.updateStateDir, 'restore-journal.json');
    }
    getRestoreLockPath() {
        return path.join(this.paths.updateStateDir, 'restore.lock');
    }
    readRestoreJournal() {
        const p = this.getRestoreJournalPath();
        if (!fs.existsSync(p))
            return null;
        try {
            return JSON.parse(fs.readFileSync(p, 'utf8'));
        }
        catch {
            return null;
        }
    }
    writeRestoreJournal(journal) {
        fs.mkdirSync(path.dirname(this.getRestoreJournalPath()), { recursive: true, mode: 0o750 });
        atomicWriteFile(this.getRestoreJournalPath(), Buffer.from(JSON.stringify(journal, null, 2) + '\n'), 0o600);
    }
    acquireRestoreLock(opId) {
        const lockPath = this.getRestoreLockPath();
        fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o750 });
        if (fs.existsSync(lockPath)) {
            try {
                const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
                if (existing.pid && existing.pid !== process.pid) {
                    try {
                        process.kill(existing.pid, 0);
                        throw new Error(`Another restoration (${existing.opId || 'active'}) is already running (PID ${existing.pid}).`);
                    }
                    catch (err) {
                        if (err instanceof Error && err.message.includes('Another restoration'))
                            throw err;
                        try {
                            fs.unlinkSync(lockPath);
                        }
                        catch { }
                    }
                }
                else if (existing.pid === process.pid) {
                    throw new Error(`Another restoration (${existing.opId || 'active'}) is already running in this process.`);
                }
            }
            catch (err) {
                if (err instanceof Error && err.message.includes('Another restoration'))
                    throw err;
                try {
                    fs.unlinkSync(lockPath);
                }
                catch { }
            }
        }
        atomicWriteFile(lockPath, Buffer.from(JSON.stringify({ opId, pid: process.pid, startedAt: new Date().toISOString() }, null, 2)), 0o600);
    }
    releaseRestoreLock() {
        const lockPath = this.getRestoreLockPath();
        if (fs.existsSync(lockPath)) {
            try {
                fs.unlinkSync(lockPath);
            }
            catch { }
        }
    }
    detectInterruptedRestore() {
        const journal = this.readRestoreJournal();
        if (!journal)
            return null;
        if (journal.stage === 'completed' || journal.stage === 'recovered')
            return null;
        if (journal.recoveryStatus === 'completed' || journal.recoveryStatus === 'recovered')
            return null;
        let pidAlive = false;
        if (journal.pid && journal.pid !== process.pid) {
            try {
                process.kill(journal.pid, 0);
                pidAlive = true;
            }
            catch {
                pidAlive = false;
            }
        }
        if (pidAlive)
            return null;
        const marked = {
            ...journal,
            stage: journal.stage === 'interrupted' ? 'interrupted' : journal.stage,
            recoveryStatus: 'interrupted_detected',
            updatedAt: new Date().toISOString(),
        };
        this.writeRestoreJournal(marked);
        return marked;
    }
    async recoverInterruptedRestore(options) {
        const started = Date.now();
        const journal = this.readRestoreJournal();
        if (!journal) {
            throw new Error('No restoration journal found to recover.');
        }
        const strategy = options?.strategy || (journal.safetyBackupId ? 'rollback_to_safety' : 'resume_source');
        const targetBackupId = strategy === 'rollback_to_safety' ? journal.safetyBackupId : journal.backupId;
        if (!targetBackupId) {
            throw new Error(`Cannot recover using strategy "${strategy}": target backup ID is missing from journal.`);
        }
        const retryCount = (journal.retryCount || 0) + 1;
        this.writeRestoreJournal({
            ...journal,
            retryCount,
            recoveryStatus: 'recovering',
            updatedAt: new Date().toISOString(),
        });
        const res = await this.restoreBackup(targetBackupId, {
            opId: journal.opId,
            safetyBackupId: journal.safetyBackupId,
            retryCount,
            preserveSessions: options?.preserveSessions ?? true,
            preserveBackups: options?.preserveBackups ?? true,
            restoreConfig: options?.restoreConfig ?? true,
            onStage: options?.onStage,
            isRecovery: true,
        });
        return {
            opId: journal.opId,
            strategy,
            restoredBackupId: targetBackupId,
            restoredTables: res.restoredTables,
            retryCount,
            durationMs: Date.now() - started,
        };
    }
    async restoreBackup(backupId, options) {
        const record = await this.getBackupById(backupId);
        if (!record) {
            throw new Error(`Backup "${backupId}" not found.`);
        }
        const archivePath = resolveConfinedPath(this.paths.backupsDir, record.file_path);
        if (!fs.existsSync(archivePath)) {
            throw new Error(`Backup archive file is missing on disk: ${record.file_path}`);
        }
        const startMs = Date.now();
        const startedAt = new Date(startMs).toISOString();
        const opId = options?.opId || `rst_${startMs}_${crypto.randomBytes(4).toString('hex')}`;
        const progBase = { operation: 'restore', opId, startedAt, startMs };
        let lastProgPersistMs = 0;
        const emitProgress = (phase, status, currentTable, processedRows, totalRows, force = false, error) => {
            const now = Date.now();
            const persist = force || status !== 'running' || now - lastProgPersistMs >= 400;
            if (persist)
                lastProgPersistMs = now;
            this.updateProgress(progBase, { phase, status, currentTable, processedRows, totalRows, error }, persist);
            if (options?.onProgress && this.lastProgress)
                options.onProgress(this.lastProgress);
        };
        emitProgress('Verifying backup', 'running', null, 0, null, true);
        const actualSha = await sha256File(archivePath);
        if (actualSha !== record.checksum_sha256) {
            throw new Error('Backup checksum mismatch — archive may be corrupted or tampered with.');
        }
        const tmpRoot = getBackupTempDir(this.paths.updateStateDir);
        this.checkFreeDisk(tmpRoot, 'backup restoration staging');
        this.acquireRestoreLock(opId);
        const stagingDir = path.join(tmpRoot, `restore-${opId}`);
        fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        let journal = null;
        try {
            // Pre-flight streaming extraction & integrity verification BEFORE any destructive DB DDL
            const staged = await this.extractArchiveToStaging(archivePath, stagingDir);
            const isEncrypted = Boolean(staged.manifest.encrypted);
            let plainDbPath = staged.dbEntryPath;
            if (isEncrypted) {
                const key = this.getExistingEncryptionKey();
                plainDbPath = path.join(stagingDir, `plain-${staged.dbEntryName}`);
                await decryptFileStreaming(staged.dbEntryPath, plainDbPath, key);
            }
            let plainConfigPath = staged.configPath;
            if (isEncrypted && staged.configPath) {
                const key = this.getExistingEncryptionKey();
                plainConfigPath = path.join(stagingDir, 'plain-config-snapshot.json');
                await decryptFileStreaming(staged.configPath, plainConfigPath, key);
            }
            const db = options?.targetDb ?? this.getDb();
            const isV2Stream = staged.dbEntryName === 'database-stream.ndjson';
            let expectedTables = staged.manifest.tables || [];
            let expectedTotalRows = staged.manifest.totalRows ?? null;
            let restoredVersion = staged.manifest.version || record.version;
            let dbPrefix = staged.manifest.tablePrefix || '';
            let backupCategory = staged.manifest.category || 'complete';
            let legacyDump = null;
            if (!isV2Stream) {
                legacyDump = JSON.parse(fs.readFileSync(plainDbPath, 'utf8'));
                expectedTables = legacyDump.metadata.tables;
                restoredVersion = legacyDump.metadata.version;
                dbPrefix = legacyDump.metadata.tablePrefix || '';
                backupCategory = legacyDump.metadata.category || 'complete';
                expectedTotalRows = Object.values(legacyDump.metadata.rowCounts || {}).reduce((a, b) => a + Number(b || 0), 0);
            }
            journal = {
                opId,
                backupId,
                backupChecksum: actualSha,
                safetyBackupId: options?.safetyBackupId ?? null,
                dbDriver: db.driver,
                dbPrefix,
                stage: 'safety_backup',
                completedTables: [],
                pendingTables: [...expectedTables],
                startedAt,
                updatedAt: startedAt,
                bootInstanceId: String(process.pid),
                pid: process.pid,
                retryCount: options?.retryCount || 0,
                recoveryStatus: options?.isRecovery ? 'recovering' : 'in_progress',
                failureReason: null,
            };
            const checkpoint = async (stage, detail) => {
                journal.stage = stage;
                journal.updatedAt = new Date().toISOString();
                this.writeRestoreJournal(journal);
                if (options?.onStage)
                    await options.onStage(stage, detail);
            };
            emitProgress('Preparing restoration', 'running', null, 0, expectedTotalRows, true);
            await checkpoint('safety_backup', { safetyBackupId: journal.safetyBackupId });
            // Optionally snapshot active sessions and backup registry before wiping/restoring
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
            let existingBackupRows = [];
            const backupsTable = db.table('backups');
            if (options?.preserveBackups !== false) {
                try {
                    existingBackupRows = await db.dumpTableRows(backupsTable);
                }
                catch {
                    existingBackupRows = [];
                }
            }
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
            let processedRows = 0;
            try {
                emitProgress('Restoring database', 'running', null, 0, expectedTotalRows, true);
                const currentViews = await db.listViews();
                for (const v of currentViews) {
                    const safeView = validateSafeIdentifier(v.name);
                    await db.executeDdl(db.driver === 'mariadb' ? `DROP VIEW IF EXISTS \`${safeView}\`` : `DROP VIEW IF EXISTS "${safeView}"`);
                }
                const currentTables = await db.listTables();
                const backupTableSet = new Set(expectedTables);
                let schemaMutated = false;
                for (const cur of currentTables) {
                    if (!backupTableSet.has(cur)) {
                        const safe = validateSafeIdentifier(cur);
                        await db.executeDdl(db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${safe}\`` : `DROP TABLE IF EXISTS "${safe}"`);
                        if (!schemaMutated) {
                            schemaMutated = true;
                            await checkpoint('schema_restore', { mutatedDdl: `DROP TABLE ${safe}`, tableCount: expectedTables.length });
                        }
                    }
                }
                const prepareTableDdl = async (tbl, ddl, idxList) => {
                    const safe = validateSafeIdentifier(tbl);
                    for (const idxName of idxList) {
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
                            if (idxMatch?.[1])
                                expectedIndexNames.add(idxMatch[1]);
                        }
                    }
                    await db.executeDdl(db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${safe}\`` : `DROP TABLE IF EXISTS "${safe}"`);
                    if (safe.endsWith('administrators')) {
                        schemaMutated = true;
                        await checkpoint('schema_restore', { table: safe, mutatedDdl: `DROP TABLE ${safe}`, adminTableDropped: true, tableCount: expectedTables.length });
                    }
                    for (const tblStmt of tableStatements) {
                        await db.executeDdl(tblStmt);
                    }
                    if (!schemaMutated) {
                        schemaMutated = true;
                        await checkpoint('schema_restore', { mutatedDdl: `RECREATE TABLE ${safe}`, tableCount: expectedTables.length });
                    }
                    deferredObjectDdls.push(...objectStatements);
                    return safe;
                };
                if (isV2Stream) {
                    // Streaming NDJSON restore with bounded memory & batched transactional inserts
                    const rl = readline.createInterface({
                        input: fs.createReadStream(plainDbPath, { encoding: 'utf8', highWaterMark: 128 * 1024 }),
                        crlfDelay: Infinity,
                    });
                    let activeTable = null;
                    let activeQuoteTbl = '';
                    let activeRowCount = 0;
                    let activeHash = null;
                    let txOpen = false;
                    let txRows = 0;
                    const TX_COMMIT_INTERVAL = db.driver === 'mariadb' ? 5000 : 10000;
                    const commitTxIfOpen = async () => {
                        if (txOpen) {
                            await db.commit();
                            txOpen = false;
                            txRows = 0;
                        }
                    };
                    try {
                        for await (const line of rl) {
                            if (!line.trim())
                                continue;
                            const obj = JSON.parse(line);
                            if (obj.type === 'table_start') {
                                await commitTxIfOpen();
                                const safe = await prepareTableDdl(obj.name, obj.ddl, obj.indexes || []);
                                activeTable = safe;
                                activeQuoteTbl = db.driver === 'mariadb' ? `\`${safe}\`` : `"${safe}"`;
                                activeRowCount = 0;
                                activeHash = crypto.createHash('sha256');
                                await db.beginTransaction();
                                txOpen = true;
                                txRows = 0;
                            }
                            else if (obj.type === 'rows') {
                                if (!activeTable)
                                    throw new Error('Malformed streaming backup: rows line before table_start.');
                                activeHash?.update(line + '\n');
                                const safeCols = obj.cols.map((c) => validateSafeIdentifier(c));
                                await this.executeBatchInsert(db, activeQuoteTbl, safeCols, obj.rows);
                                activeRowCount += obj.rows.length;
                                processedRows += obj.rows.length;
                                txRows += obj.rows.length;
                                if (txRows >= TX_COMMIT_INTERVAL) {
                                    await db.commit();
                                    await db.beginTransaction();
                                    txRows = 0;
                                }
                                emitProgress('Restoring database', 'running', activeTable, processedRows, expectedTotalRows);
                            }
                            else if (obj.type === 'table_end') {
                                await commitTxIfOpen();
                                if (activeTable && activeRowCount !== obj.rowCount) {
                                    throw new Error(`Row count mismatch in table "${activeTable}" (restored ${activeRowCount}, expected ${obj.rowCount}).`);
                                }
                                if (activeTable && activeHash && activeHash.digest('hex') !== obj.sha256) {
                                    throw new Error(`Checksum mismatch in streamed table "${activeTable}".`);
                                }
                                if (activeTable) {
                                    restoredTables.push(activeTable);
                                    journal.completedTables.push(activeTable);
                                    journal.pendingTables = journal.pendingTables.filter((t) => t !== activeTable);
                                    await checkpoint('record_restore', { table: activeTable, completedCount: restoredTables.length });
                                }
                                activeTable = null;
                                activeHash = null;
                            }
                            else if (obj.type === 'view') {
                                await commitTxIfOpen();
                                const safeView = validateSafeIdentifier(obj.name);
                                await db.executeDdl(db.driver === 'mariadb' ? `DROP VIEW IF EXISTS \`${safeView}\`` : `DROP VIEW IF EXISTS "${safeView}"`);
                                if (obj.sql.trim()) {
                                    await db.executeDdl(obj.sql);
                                    expectedViewNames.add(safeView);
                                }
                            }
                        }
                        await commitTxIfOpen();
                    }
                    catch (streamErr) {
                        if (txOpen) {
                            try {
                                await db.rollback();
                            }
                            catch { }
                            txOpen = false;
                        }
                        rl.close();
                        throw streamErr;
                    }
                }
                else if (legacyDump) {
                    // Legacy v1.0 database-dump.json restore (also using batched transactional inserts!)
                    for (const tbl of legacyDump.metadata.tables) {
                        const ddl = legacyDump.schema[tbl];
                        if (!ddl)
                            continue;
                        const safe = await prepareTableDdl(tbl, ddl, legacyDump.metadata.indexes?.[tbl] || []);
                        const rows = legacyDump.data[tbl] || [];
                        if (rows.length > 0) {
                            const safeCols = Object.keys(rows[0]).map((c) => validateSafeIdentifier(c));
                            const quoteTbl = db.driver === 'mariadb' ? `\`${safe}\`` : `"${safe}"`;
                            const matrix = rows.map((r) => safeCols.map((c) => r[c] ?? null));
                            await db.withTransaction(async (tx) => {
                                await this.executeBatchInsert(tx, quoteTbl, safeCols, matrix);
                            });
                            processedRows += rows.length;
                            emitProgress('Restoring database', 'running', safe, processedRows, expectedTotalRows);
                        }
                        restoredTables.push(safe);
                        journal.completedTables.push(safe);
                        journal.pendingTables = journal.pendingTables.filter((t) => t !== safe);
                        await checkpoint('record_restore', { table: safe, completedCount: restoredTables.length });
                    }
                    for (const view of legacyDump.views || []) {
                        const safeView = validateSafeIdentifier(view.name);
                        await db.executeDdl(db.driver === 'mariadb' ? `DROP VIEW IF EXISTS \`${safeView}\`` : `DROP VIEW IF EXISTS "${safeView}"`);
                        if (view.sql.trim()) {
                            await db.executeDdl(view.sql);
                            expectedViewNames.add(safeView);
                        }
                    }
                }
                for (const objStmt of deferredObjectDdls) {
                    await db.executeDdl(objStmt);
                }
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
                if (options?.preserveBackups !== false && existingBackupRows.length > 0) {
                    const quoteBackups = db.driver === 'mariadb' ? `\`${backupsTable}\`` : `"${backupsTable}"`;
                    for (const b of existingBackupRows) {
                        const exists = await db.query(`SELECT backup_id FROM ${quoteBackups} WHERE backup_id = ? LIMIT 1`, [b.backup_id]);
                        if (exists.rows.length === 0) {
                            const cols = Object.keys(b).filter((c) => c !== 'id').map((c) => validateSafeIdentifier(c));
                            const colList = cols.map((c) => (db.driver === 'mariadb' ? `\`${c}\`` : `"${c}"`)).join(', ');
                            const placeholders = cols.map(() => '?').join(', ');
                            await db.query(`INSERT INTO ${quoteBackups} (${colList}) VALUES (${placeholders})`, cols.map((c) => b[c] ?? null));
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
            emitProgress('Restoring files', 'running', null, processedRows, expectedTotalRows, true);
            if (options?.restoreConfig !== false) {
                if (plainConfigPath && fs.existsSync(plainConfigPath)) {
                    atomicWriteFile(this.paths.configFile, fs.readFileSync(plainConfigPath), 0o600);
                }
                await checkpoint('config_restore', { configWritten: Boolean(plainConfigPath) });
            }
            const isFullMediaCategory = backupCategory === 'complete' || backupCategory === 'media';
            const mediaRootDir = path.join(this.paths.storageDir, 'media');
            if ((staged.mediaFiles.length > 0 || isFullMediaCategory) && fs.existsSync(mediaRootDir)) {
                const expectedMediaRel = new Set(staged.mediaFiles.map((e) => e.relPath.replace(/\\/g, '/')));
                const pruneOrphanMedia = (dir) => {
                    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                        const full = path.join(dir, ent.name);
                        if (ent.isDirectory()) {
                            pruneOrphanMedia(full);
                        }
                        else {
                            const rel = path.relative(mediaRootDir, full).replace(/\\/g, '/');
                            if (!expectedMediaRel.has(rel)) {
                                try {
                                    fs.unlinkSync(full);
                                }
                                catch { }
                            }
                        }
                    }
                };
                pruneOrphanMedia(mediaRootDir);
            }
            let mediaWritten = 0;
            for (const mf of staged.mediaFiles) {
                const dest = resolveConfinedPath(mediaRootDir, mf.relPath);
                fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o750 });
                fs.copyFileSync(mf.stagedPath, dest);
                try {
                    fs.chmodSync(dest, 0o640);
                }
                catch { }
                mediaWritten++;
                if (mediaWritten === 1) {
                    await checkpoint('media_restore', { file: `media/${mf.relPath}`, mediaWritten });
                }
            }
            for (const pf of staged.pluginFiles) {
                const dest = resolveConfinedPath(path.join(this.paths.sharedRoot, 'plugins'), pf.relPath);
                fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o750 });
                fs.copyFileSync(pf.stagedPath, dest);
                try {
                    fs.chmodSync(dest, 0o640);
                }
                catch { }
            }
            if (mediaWritten === 0) {
                await checkpoint('media_restore', { mediaWritten: 0 });
            }
            emitProgress('Validating integrity', 'running', null, processedRows, expectedTotalRows, true);
            await checkpoint('final_verify');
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
            journal.stage = options?.isRecovery ? 'recovered' : 'completed';
            journal.recoveryStatus = options?.isRecovery ? 'recovered' : 'completed';
            journal.completedAt = new Date().toISOString();
            journal.updatedAt = journal.completedAt;
            this.writeRestoreJournal(journal);
            emitProgress('Completed', 'completed', null, processedRows, processedRows, true);
            return {
                restoredTables,
                restoredIndexes: Array.from(expectedIndexNames),
                restoredViews: Array.from(expectedViewNames),
                restoredVersion,
            };
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitProgress('Failed', 'failed', null, 0, null, true, msg);
            if (journal) {
                journal.failureReason = msg;
                journal.recoveryStatus = 'interrupted_detected';
                journal.updatedAt = new Date().toISOString();
                this.writeRestoreJournal(journal);
            }
            throw err;
        }
        finally {
            this.releaseRestoreLock();
            try {
                fs.rmSync(stagingDir, { recursive: true, force: true });
            }
            catch { }
        }
    }
    async verifyBackupById(backupId) {
        const record = await this.getBackupById(backupId);
        if (!record)
            return { ok: false, error: 'Backup record not found.' };
        const archivePath = resolveConfinedPath(this.paths.backupsDir, record.file_path);
        if (!fs.existsSync(archivePath))
            return { ok: false, error: 'Backup archive file missing on disk.' };
        const actualSha = await sha256File(archivePath);
        if (actualSha !== record.checksum_sha256) {
            return { ok: false, error: 'Backup SHA-256 checksum mismatch.' };
        }
        const ok = await this.verifyBackupArchive(archivePath);
        if (!ok)
            return { ok: false, error: 'Internal backup manifest verification failed.' };
        return { ok: true };
    }
    getBackupFilePath(record) {
        return resolveConfinedPath(this.paths.backupsDir, record.file_path);
    }
    async setBackupProtected(backupId, isProtected) {
        const record = await this.getBackupById(backupId);
        if (!record)
            return null;
        const meta = JSON.parse(record.metadata_json || '{}');
        meta.isProtected = isProtected;
        const db = this.getDb();
        await db.query(`UPDATE ${db.table('backups')} SET metadata_json = ? WHERE backup_id = ?`, [JSON.stringify(meta), backupId]);
        return this.getBackupById(backupId);
    }
    async getStorageUsage() {
        const all = await this.listBackups(100);
        const totalBytes = all.reduce((acc, b) => acc + Number(b.size_bytes || 0), 0);
        const freeBytes = getAvailableDiskBytes(this.paths.backupsDir);
        return { count: all.length, totalBytes, freeBytes };
    }
    async deleteBackup(backupId) {
        const all = await this.listBackups(100);
        const record = all.find((b) => b.backup_id === backupId);
        if (!record)
            throw new Error(`Backup "${backupId}" not found.`);
        const meta = JSON.parse(record.metadata_json || '{}');
        if (meta.isProtected) {
            throw new Error('Protected backup cannot be deleted until unprotected.');
        }
        if (all.length <= 1) {
            throw new Error('Cannot delete the only remaining recovery backup.');
        }
        const filePath = resolveConfinedPath(this.paths.backupsDir, record.file_path);
        if (fs.existsSync(filePath))
            fs.unlinkSync(filePath);
        const db = this.getDb();
        await db.query(`DELETE FROM ${db.table('backups')} WHERE backup_id = ?`, [backupId]);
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
                const meta = JSON.parse(old.metadata_json || '{}');
                if (meta.isProtected)
                    continue;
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
    getBackupSchedulePath() {
        return path.join(this.paths.updateStateDir, 'backup-schedule.json');
    }
    getBackupSchedule() {
        const defaults = {
            enabled: false,
            frequency: 'daily',
            category: 'complete',
            encrypt: false,
            keepCount: 7,
            nextRunAt: null,
            lastRunAt: null,
            lastBackupId: null,
            lastError: null,
        };
        const file = this.getBackupSchedulePath();
        if (!fs.existsSync(file))
            return defaults;
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            return { ...defaults, ...parsed };
        }
        catch {
            return defaults;
        }
    }
    saveBackupSchedule(patch) {
        const current = this.getBackupSchedule();
        const freq = patch.frequency && ['hourly', 'daily', 'weekly'].includes(patch.frequency) ? patch.frequency : current.frequency;
        const cat = patch.category && ['database', 'config', 'media', 'plugins', 'complete'].includes(patch.category) ? patch.category : current.category;
        const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;
        const nextRunAt = patch.nextRunAt !== undefined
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
    async runScheduledBackupIfDue(version, nowMs = Date.now()) {
        if (this.scheduledBackupRunning)
            return { ran: false };
        const sched = this.getBackupSchedule();
        if (!sched.enabled || !sched.nextRunAt)
            return { ran: false };
        const dueMs = Date.parse(sched.nextRunAt);
        if (!Number.isFinite(dueMs) || nowMs < dueMs)
            return { ran: false };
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
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.saveBackupSchedule({
                lastError: msg,
                nextRunAt: new Date(nowMs + Math.min(intervalMs, 3600_000)).toISOString(),
            });
            return { ran: false, error: msg };
        }
        finally {
            this.scheduledBackupRunning = false;
        }
    }
}
