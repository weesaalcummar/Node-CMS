import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseSqlStatements } from './sql-parser.js';
import { acquireExclusiveLock, releaseExclusiveLock } from './schema-helpers.js';
export function computeMigrationChecksum(content) {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}
function replaceTablePrefixTokens(sql, db) {
    return sql.replace(/\{\{prefix\}\}/g, db.prefix);
}
/**
 * Loads declarative JSON migration files from an update package directory.
 * Only validated, structured SQL statements are executed — never arbitrary JS code from uploads.
 */
export function loadJsonMigrationsFromDir(dirPath) {
    if (!fs.existsSync(dirPath))
        return [];
    const files = fs
        .readdirSync(dirPath)
        .filter((f) => f.endsWith('.migration.json'))
        .sort((a, b) => a.localeCompare(b));
    const defs = [];
    for (const file of files) {
        const raw = fs.readFileSync(path.join(dirPath, file), 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed.id || !/^[a-zA-Z0-9_.-]{3,120}$/.test(parsed.id)) {
            throw new Error(`Invalid migration id in ${file}`);
        }
        const checksum = computeMigrationChecksum(raw);
        defs.push({
            id: parsed.id,
            description: parsed.description || parsed.id,
            checksum,
            reversible: Boolean(parsed.reversible && (parsed.mariadbDown?.length || parsed.sqliteDown?.length || parsed.downSql)),
            up: async (db) => {
                const statements = db.driver === 'mariadb'
                    ? parsed.mariadbUp ?? (parsed.upSql ? parseSqlStatements(parsed.upSql, parsed.delimiter) : [])
                    : parsed.sqliteUp ?? (parsed.upSql ? parseSqlStatements(parsed.upSql, parsed.delimiter) : []);
                if (statements.length === 0) {
                    throw new Error(`Migration ${parsed.id} contains no statements for driver ${db.driver}`);
                }
                for (const stmt of statements) {
                    const sql = replaceTablePrefixTokens(stmt, db);
                    await db.executeDdl(sql);
                }
            },
            down: async (db) => {
                const statements = db.driver === 'mariadb'
                    ? parsed.mariadbDown ?? (parsed.downSql ? parseSqlStatements(parsed.downSql, parsed.delimiter) : [])
                    : parsed.sqliteDown ?? (parsed.downSql ? parseSqlStatements(parsed.downSql, parsed.delimiter) : []);
                for (const stmt of statements) {
                    const sql = replaceTablePrefixTokens(stmt, db);
                    await db.executeDdl(sql);
                }
            },
        });
    }
    return defs;
}
export class MigrationExecutionError extends Error {
    migrationId;
    dbCode;
    dbErrno;
    dbSqlState;
    causeMessage;
    constructor(params) {
        super(params.message);
        this.name = 'MigrationExecutionError';
        this.migrationId = params.migrationId;
        this.dbCode = params.dbCode;
        this.dbErrno = params.dbErrno;
        this.dbSqlState = params.dbSqlState;
        this.causeMessage = params.causeMessage;
    }
}
export class MigrationEngine {
    db;
    lockFile;
    constructor(db, lockDir) {
        this.db = db;
        this.lockFile = path.join(lockDir, 'migration.lock');
    }
    quoteTable(logicalName) {
        const tbl = this.db.table(logicalName);
        return this.db.driver === 'mariadb' ? `\`${tbl}\`` : `"${tbl}"`;
    }
    async ensureMigrationTable() {
        const tbl = this.db.table('schema_migrations');
        if (this.db.driver === 'mariadb') {
            await this.db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${tbl}\` (
          id VARCHAR(128) NOT NULL PRIMARY KEY,
          description VARCHAR(255) NOT NULL,
          checksum CHAR(64) NOT NULL,
          status VARCHAR(24) NOT NULL,
          executed_at VARCHAR(40) NOT NULL,
          execution_ms INT NOT NULL DEFAULT 0,
          error_message TEXT NULL,
          INDEX idx_migrations_status (status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        }
        else {
            await this.db.executeDdl(`CREATE TABLE IF NOT EXISTS "${tbl}" (
          id TEXT PRIMARY KEY,
          description TEXT NOT NULL,
          checksum TEXT NOT NULL,
          status TEXT NOT NULL,
          executed_at TEXT NOT NULL,
          execution_ms INTEGER NOT NULL DEFAULT 0,
          error_message TEXT
        )`);
        }
    }
    acquireLock() {
        acquireExclusiveLock(this.lockFile, { scope: 'migration' }, 'Another database migration is currently running (lock held).');
    }
    releaseLock() {
        releaseExclusiveLock(this.lockFile);
    }
    async getHistory() {
        await this.ensureMigrationTable();
        const quotedTbl = this.quoteTable('schema_migrations');
        const res = await this.db.query(`SELECT id, description, checksum, status, executed_at, execution_ms, error_message FROM ${quotedTbl} ORDER BY executed_at ASC, id ASC`);
        return res.rows;
    }
    /**
     * Read-only inspection of pending migrations without modifying the live database.
     */
    async inspectPending(migrations) {
        const existing = await this.getHistory();
        const appliedMap = new Map(existing.map((r) => [r.id, r]));
        const pending = [];
        for (const mig of migrations) {
            const prev = appliedMap.get(mig.id);
            if (prev && prev.status === 'applied')
                continue;
            const classification = mig.classification || 'additive';
            pending.push({
                id: mig.id,
                description: mig.description,
                classification,
                requiresApproval: classification !== 'additive',
            });
        }
        return pending;
    }
    async runUp(migrations, options) {
        await this.ensureMigrationTable();
        this.acquireLock();
        const quotedTbl = this.quoteTable('schema_migrations');
        const applied = [];
        const skipped = [];
        const approvedSet = new Set(options?.approvedMigrationIds || []);
        try {
            const existing = await this.getHistory();
            const map = new Map(existing.map((r) => [r.id, r]));
            for (const mig of migrations) {
                const prev = map.get(mig.id);
                if (prev && prev.status === 'applied') {
                    if (prev.checksum !== mig.checksum) {
                        throw new MigrationExecutionError({
                            migrationId: mig.id,
                            message: `Migration checksum mismatch for ${mig.id}. Applied=${prev.checksum.slice(0, 12)} Current=${mig.checksum.slice(0, 12)}`,
                            causeMessage: 'Migration checksum mismatch against recorded database history.',
                        });
                    }
                    skipped.push(mig.id);
                    continue;
                }
                const classification = mig.classification || 'additive';
                if (classification !== 'additive' && !options?.allowRisky && !approvedSet.has(mig.id)) {
                    throw new MigrationExecutionError({
                        migrationId: mig.id,
                        message: `Migration ${mig.id} is classified as "${classification}" and requires explicit administrative approval before execution.`,
                        causeMessage: `Blocked automatic execution of ${classification} migration.`,
                    });
                }
                const start = Date.now();
                try {
                    await mig.up(this.db);
                    const elapsed = Date.now() - start;
                    if (prev) {
                        await this.db.query(`UPDATE ${quotedTbl} SET description = ?, checksum = ?, status = ?, executed_at = ?, execution_ms = ?, error_message = NULL WHERE id = ?`, [mig.description, mig.checksum, 'applied', new Date().toISOString(), elapsed, mig.id]);
                    }
                    else {
                        await this.db.query(`INSERT INTO ${quotedTbl} (id, description, checksum, status, executed_at, execution_ms, error_message) VALUES (?, ?, ?, ?, ?, ?, NULL)`, [mig.id, mig.description, mig.checksum, 'applied', new Date().toISOString(), elapsed]);
                    }
                    applied.push(mig.id);
                }
                catch (err) {
                    const elapsed = Date.now() - start;
                    const dbErr = err;
                    const msg = dbErr instanceof Error ? dbErr.message : String(err);
                    const safeErrorMsg = msg.slice(0, 2000);
                    try {
                        if (prev) {
                            await this.db.query(`UPDATE ${quotedTbl} SET status = ?, executed_at = ?, execution_ms = ?, error_message = ? WHERE id = ?`, ['failed', new Date().toISOString(), elapsed, safeErrorMsg, mig.id]);
                        }
                        else {
                            await this.db.query(`INSERT INTO ${quotedTbl} (id, description, checksum, status, executed_at, execution_ms, error_message) VALUES (?, ?, ?, ?, ?, ?, ?)`, [mig.id, mig.description, mig.checksum, 'failed', new Date().toISOString(), elapsed, safeErrorMsg]);
                        }
                    }
                    catch {
                        // Preserve root migration error if secondary status logging fails
                    }
                    throw new MigrationExecutionError({
                        migrationId: mig.id,
                        message: `Migration ${mig.id} failed: ${msg}`,
                        dbCode: dbErr?.code,
                        dbErrno: dbErr?.errno,
                        dbSqlState: dbErr?.sqlState,
                        causeMessage: msg,
                    });
                }
            }
            return { applied, skipped };
        }
        finally {
            this.releaseLock();
        }
    }
    async runDown(migrations) {
        await this.ensureMigrationTable();
        this.acquireLock();
        const quotedTbl = this.quoteTable('schema_migrations');
        const reverted = [];
        try {
            const reversed = [...migrations].reverse();
            for (const mig of reversed) {
                if (!mig.down)
                    continue;
                const check = await this.db.query(`SELECT id, status FROM ${quotedTbl} WHERE id = ?`, [mig.id]);
                if (check.rows[0]?.status !== 'applied')
                    continue;
                await mig.down(this.db);
                await this.db.query(`DELETE FROM ${quotedTbl} WHERE id = ?`, [mig.id]);
                reverted.push(mig.id);
            }
            return reverted;
        }
        finally {
            this.releaseLock();
        }
    }
}
