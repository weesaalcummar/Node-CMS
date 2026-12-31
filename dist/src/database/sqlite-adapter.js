import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { validateSafeIdentifier, validateTablePrefix, } from './types.js';
const require = createRequire(import.meta.url);
function openSqlite(filePath) {
    if (filePath !== ':memory:') {
        fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o750 });
    }
    // Load Node.js built-in node:sqlite (available in Node 22.5+)
    const mod = require('node:sqlite');
    const db = new mod.DatabaseSync(filePath);
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA cache_size = -16384;');
    db.exec('PRAGMA temp_store = MEMORY;');
    if (filePath !== ':memory:') {
        if (process.env.BH_SQLITE_WAL === 'true') {
            db.exec('PRAGMA journal_mode = WAL;');
            db.exec('PRAGMA synchronous = NORMAL;');
        }
        else {
            try {
                db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
            }
            catch {
                // Ignore if not currently in WAL mode
            }
            db.exec('PRAGMA journal_mode = DELETE;');
            db.exec('PRAGMA synchronous = FULL;');
        }
    }
    const row = db.prepare('SELECT sqlite_version() AS ver').all()[0];
    return { db, version: String(row?.ver || 'unknown') };
}
function normalizeParam(val) {
    if (val === undefined)
        return null;
    if (typeof val === 'boolean')
        return val ? 1 : 0;
    if (val instanceof Date)
        return val.toISOString();
    return val;
}
export class SqliteAdapter {
    driver = 'sqlite';
    prefix;
    db;
    version;
    filePath;
    inTransaction = false;
    txQueue = Promise.resolve();
    constructor(config) {
        this.prefix = validateTablePrefix(config.prefix || 'bh_');
        this.filePath = config.sqlitePath || ':memory:';
        const opened = openSqlite(this.filePath);
        this.db = opened.db;
        this.version = opened.version;
    }
    table(name) {
        return validateSafeIdentifier(`${this.prefix}${name}`);
    }
    resolveTableName(tableName, options) {
        return options?.prefixed ? validateSafeIdentifier(tableName) : this.table(tableName);
    }
    async query(sql, params = []) {
        const stmt = this.db.prepare(sql);
        const normParams = params.map(normalizeParam);
        // Strip SQL comments and single-quoted string literals before classifying read queries (DB-05)
        const stripped = sql
            .replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/g, '')
            .trim()
            .toUpperCase();
        const unquoted = stripped
            .replace(/'(?:''|[^'])*'/g, "''")
            .replace(/--[^\n]*/g, ' ')
            .replace(/\/\*[\s\S]*?\*\//g, ' ');
        if (stripped.startsWith('SELECT') ||
            stripped.startsWith('PRAGMA') ||
            stripped.startsWith('WITH') ||
            stripped.startsWith('EXPLAIN') ||
            /\bRETURNING\b/.test(unquoted)) {
            const rows = stmt.all(...normParams);
            return { rows, affectedRows: 0, insertId: null };
        }
        const res = stmt.run(...normParams);
        return {
            rows: [],
            affectedRows: Number(res.changes ?? 0),
            insertId: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : null,
        };
    }
    async executeDdl(sql) {
        this.db.exec(sql);
    }
    async ping() {
        const start = Date.now();
        try {
            const row = this.db.prepare('SELECT 1 AS ok').all()[0];
            const ok = Number(row?.ok || 0) === 1;
            return {
                ok,
                latencyMs: Date.now() - start,
                version: `SQLite ${this.version}`,
            };
        }
        catch {
            return {
                ok: false,
                latencyMs: Date.now() - start,
                version: `SQLite ${this.version} (disconnected)`,
            };
        }
    }
    async listTables() {
        const res = await this.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
        return res.rows.map((r) => String(r.name));
    }
    async dumpTableRows(tableName) {
        const safe = validateSafeIdentifier(tableName);
        const res = await this.query(`SELECT * FROM "${safe}"`);
        return res.rows;
    }
    async streamTableRows(tableName, batchSize, onBatch) {
        const safe = validateSafeIdentifier(tableName);
        const size = Math.max(50, Math.min(batchSize || 1000, 10000));
        const stmt = this.db.prepare(`SELECT * FROM "${safe}"`);
        const iter = typeof stmt.iterate === 'function' ? stmt.iterate() : stmt.all();
        let batch = [];
        let total = 0;
        for (const row of iter) {
            batch.push(row);
            total++;
            if (batch.length >= size) {
                const toSend = batch;
                batch = [];
                await onBatch(toSend);
            }
        }
        if (batch.length > 0) {
            await onBatch(batch);
        }
        return total;
    }
    async getTableColumns(tableName) {
        const safe = validateSafeIdentifier(tableName);
        const res = await this.query(`PRAGMA table_info("${safe}")`);
        return res.rows.map((r) => String(r.name));
    }
    async tableExists(tableName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const res = await this.query("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", [fullTable]);
        return res.rows.length > 0;
    }
    async columnExists(tableName, columnName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const safeCol = validateSafeIdentifier(columnName).toLowerCase();
        if (!(await this.tableExists(fullTable, { prefixed: true }))) {
            return false;
        }
        const res = await this.query(`PRAGMA table_info("${fullTable}")`);
        return res.rows.some((r) => String(r.name || '').toLowerCase() === safeCol);
    }
    async indexExists(tableName, indexName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const safeIdx = validateSafeIdentifier(indexName).toLowerCase();
        if (!(await this.tableExists(fullTable, { prefixed: true }))) {
            return false;
        }
        const res = await this.query(`PRAGMA index_list("${fullTable}")`);
        return res.rows.some((r) => String(r.name || '').toLowerCase() === safeIdx);
    }
    async foreignKeyExists(tableName, fkName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const safeFk = validateSafeIdentifier(fkName);
        const res = await this.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", [fullTable]);
        const ddl = String(res.rows[0]?.sql || '');
        if (!ddl)
            return false;
        const namedPattern = new RegExp(`CONSTRAINT\\s+["\`[]?${safeFk}["\`\\]]?\\s+FOREIGN\\s+KEY\\b`, 'i');
        if (namedPattern.test(ddl))
            return true;
        return false;
    }
    async constraintExists(tableName, constraintName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const safeName = validateSafeIdentifier(constraintName);
        const res = await this.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", [fullTable]);
        const ddl = String(res.rows[0]?.sql || '');
        if (!ddl)
            return false;
        const namedPattern = new RegExp(`CONSTRAINT\\s+["\`[]?${safeName}["\`\\]]?\\b`, 'i');
        if (namedPattern.test(ddl))
            return true;
        return this.indexExists(fullTable, safeName, { prefixed: true });
    }
    async exportSchemaDdl(tableName) {
        const safe = validateSafeIdentifier(tableName);
        const tblRes = await this.query("SELECT sql FROM sqlite_master WHERE type='table' AND name = ?", [safe]);
        const tableSql = String(tblRes.rows[0]?.sql || '').trim();
        if (!tableSql)
            return '';
        const objRes = await this.query("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY CASE type WHEN 'index' THEN 0 ELSE 1 END, name ASC", [safe]);
        const statements = [tableSql, ...objRes.rows.map((r) => String(r.sql || '').trim()).filter(Boolean)].map((stmt) => stmt.endsWith(';') ? stmt : `${stmt};`);
        return statements.join('\n');
    }
    async listIndexes(tableName) {
        if (tableName) {
            const safe = validateSafeIdentifier(tableName);
            const res = await this.query("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name ASC", [safe]);
            return res.rows.map((r) => ({
                name: String(r.name),
                tableName: String(r.tbl_name),
                sql: String(r.sql || ''),
            }));
        }
        const res = await this.query("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY tbl_name ASC, name ASC");
        return res.rows.map((r) => ({
            name: String(r.name),
            tableName: String(r.tbl_name),
            sql: String(r.sql || ''),
        }));
    }
    async listViews() {
        const res = await this.query("SELECT name, sql FROM sqlite_master WHERE type='view' AND sql IS NOT NULL ORDER BY name ASC");
        return res.rows.map((r) => ({
            name: String(r.name),
            sql: String(r.sql || ''),
        }));
    }
    async checkCompatibility(requiredPrefix, knownCmsTables) {
        const cleanPrefix = validateTablePrefix(requiredPrefix);
        const existingTables = await this.listTables();
        const expected = new Set(knownCmsTables.map((t) => `${cleanPrefix}${t}`));
        const hasConflicts = existingTables.some((t) => expected.has(t));
        const warnings = [];
        const migTable = validateSafeIdentifier(`${cleanPrefix}schema_migrations`);
        const instTable = validateSafeIdentifier(`${cleanPrefix}installations`);
        let appliedMigrations = [];
        let failedMigrations = [];
        let existingCompletedInstall = false;
        if (await this.tableExists(migTable, { prefixed: true })) {
            try {
                const migRows = await this.query(`SELECT id, status, error_message FROM "${migTable}" ORDER BY id ASC`);
                appliedMigrations = migRows.rows.filter((r) => r.status === 'applied').map((r) => r.id);
                failedMigrations = migRows.rows
                    .filter((r) => r.status === 'failed')
                    .map((r) => ({ id: r.id, error: r.error_message || null }));
            }
            catch {
                // Ignore
            }
        }
        if (await this.tableExists(instTable, { prefixed: true })) {
            try {
                const instRows = await this.query(`SELECT status FROM "${instTable}" WHERE status = 'installed' LIMIT 1`);
                existingCompletedInstall = instRows.rows.length > 0;
            }
            catch {
                existingCompletedInstall = false;
            }
        }
        const partialInstallDetected = !existingCompletedInstall && (hasConflicts || appliedMigrations.length > 0 || failedMigrations.length > 0);
        if (partialInstallDetected) {
            warnings.push('Incomplete CMS schema tables detected; installer can resume safely.');
        }
        const probeName = validateSafeIdentifier(`_bh_probe_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`);
        let canCreateTable = false;
        let canAlterTable = false;
        let canInsert = false;
        let canDropTable = false;
        try {
            await this.executeDdl(`CREATE TABLE "${probeName}" (id INTEGER PRIMARY KEY, val TEXT)`);
            canCreateTable = true;
            await this.executeDdl(`ALTER TABLE "${probeName}" ADD COLUMN probe_extra TEXT`);
            await this.executeDdl(`CREATE INDEX "idx_probe_val_${probeName}" ON "${probeName}"(val)`);
            canAlterTable = await this.columnExists(probeName, 'probe_extra', { prefixed: true });
            await this.query(`INSERT INTO "${probeName}" (id, val, probe_extra) VALUES (?, ?, ?)`, [1, 'ok', 'verified']);
            canInsert = true;
            await this.executeDdl(`DROP TABLE "${probeName}"`);
            canDropTable = true;
        }
        catch {
            try {
                await this.executeDdl(`DROP TABLE IF EXISTS "${probeName}"`);
            }
            catch {
                // Ignore
            }
        }
        return {
            driver: 'sqlite',
            engine: 'SQLite',
            version: this.version,
            serverInfo: `Embedded SQLite ${this.version} (${this.filePath === ':memory:' ? 'in-memory' : path.basename(this.filePath)})`,
            minVersionMet: true,
            utf8mb4Supported: true,
            collationSupported: true,
            innoDbSupported: true,
            preparedStatementsOk: true,
            existingTables,
            hasConflicts,
            partialInstallDetected,
            existingCompletedInstall,
            appliedMigrations,
            failedMigrations,
            canCreateTable,
            canAlterTable,
            canInsert,
            canDropTable,
            warnings,
        };
    }
    async withTransaction(fn) {
        // Serialize transactions on the single SQLite connection so concurrent callers never interleave (DB-01).
        let release;
        const prev = this.txQueue;
        this.txQueue = new Promise((resolve) => {
            release = resolve;
        });
        await prev;
        this.db.exec('BEGIN IMMEDIATE;');
        this.inTransaction = true;
        const self = this;
        const txAdapter = {
            driver: this.driver,
            prefix: this.prefix,
            table: (name) => this.table(name),
            query: (sql, params) => self.query(sql, params),
            executeDdl: (sql) => self.executeDdl(sql),
            ping: () => self.ping(),
            listTables: () => self.listTables(),
            dumpTableRows: (t) => self.dumpTableRows(t),
            streamTableRows: (t, b, fn) => self.streamTableRows(t, b, fn),
            getTableColumns: (t) => self.getTableColumns(t),
            tableExists: (t, o) => self.tableExists(t, o),
            columnExists: (t, c, o) => self.columnExists(t, c, o),
            indexExists: (t, i, o) => self.indexExists(t, i, o),
            foreignKeyExists: (t, f, o) => self.foreignKeyExists(t, f, o),
            constraintExists: (t, c, o) => self.constraintExists(t, c, o),
            exportSchemaDdl: (t) => self.exportSchemaDdl(t),
            listIndexes: (t) => self.listIndexes(t),
            listViews: () => self.listViews(),
            checkCompatibility: (p, k) => self.checkCompatibility(p, k),
            beginTransaction: async () => { },
            commit: async () => { },
            rollback: async () => { },
            withTransaction: async (nested) => nested(txAdapter),
            close: async () => { },
        };
        try {
            const result = await fn(txAdapter);
            this.db.exec('COMMIT;');
            return result;
        }
        catch (err) {
            try {
                this.db.exec('ROLLBACK;');
            }
            catch {
                // Ignore rollback failure
            }
            throw err;
        }
        finally {
            this.inTransaction = false;
            release();
        }
    }
    async withConsistentSnapshot(fn) {
        if (this.filePath === ':memory:') {
            return await fn(this);
        }
        // Check whether WAL mode is enabled. In WAL mode, a separate readOnly connection runs
        // concurrently alongside writers without blocking. In rollback-journal mode (DELETE),
        // serialize against writer transactions via txQueue so BEGIN never hits SQLITE_BUSY.
        let isWal = false;
        try {
            const jm = await this.query('PRAGMA journal_mode;');
            isWal = String(jm.rows[0]?.journal_mode || '').toLowerCase() === 'wal';
        }
        catch {
            isWal = false;
        }
        let releaseQueue = null;
        if (!isWal) {
            const prev = this.txQueue;
            this.txQueue = new Promise((resolve) => {
                releaseQueue = resolve;
            });
            await prev;
        }
        const mod = require('node:sqlite');
        const snapDb = new mod.DatabaseSync(this.filePath, { readOnly: true });
        let closed = false;
        const closeOnce = () => {
            if (!closed) {
                closed = true;
                try {
                    snapDb.close();
                }
                catch { }
            }
            if (releaseQueue) {
                const fnRel = releaseQueue;
                releaseQueue = null;
                fnRel();
            }
        };
        const snapQuery = async (sql, params = []) => {
            const trimmed = sql.trim().toUpperCase();
            if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.startsWith('WITH')) {
                const stmt = snapDb.prepare(sql);
                const rows = stmt.all(...params);
                return { rows, affectedRows: 0, insertId: null };
            }
            throw new Error(`Read-only consistent snapshot connection rejected non-read statement: ${sql.slice(0, 60)}`);
        };
        try {
            snapDb.exec('PRAGMA busy_timeout = 5000;');
            // Acquires a true isolated WAL point-in-time read snapshot on this separate connection.
            // Any failure propagates loudly; concurrent writes on the primary writer handle continue unimpeded.
            snapDb.exec('BEGIN;');
            const snapAdapter = {
                driver: this.driver,
                prefix: this.prefix,
                table: (name) => this.table(name),
                query: snapQuery,
                executeDdl: async () => {
                    throw new Error('Read-only consistent snapshot connection does not permit DDL.');
                },
                ping: async () => {
                    const t0 = Date.now();
                    const res = await snapQuery('SELECT sqlite_version() AS v');
                    return { ok: true, latencyMs: Date.now() - t0, version: String(res.rows[0]?.v || 'unknown') };
                },
                listTables: async () => {
                    const res = await snapQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
                    const rows = res.rows.map((r) => String(r.name));
                    return this.prefix ? rows.filter((t) => t.startsWith(this.prefix)) : rows;
                },
                dumpTableRows: async (t) => {
                    const safe = validateSafeIdentifier(t);
                    return (await snapQuery(`SELECT * FROM "${safe}"`)).rows;
                },
                streamTableRows: async (tableName, batchSize, onBatch) => {
                    const safe = validateSafeIdentifier(tableName);
                    const size = Math.max(50, Math.min(batchSize || 500, 10000));
                    const stmt = snapDb.prepare(`SELECT * FROM "${safe}"`);
                    const iter = typeof stmt.iterate === 'function' ? stmt.iterate() : stmt.all();
                    let batch = [];
                    let total = 0;
                    for (const row of iter) {
                        batch.push(row);
                        total++;
                        if (batch.length >= size) {
                            const toSend = batch;
                            batch = [];
                            await onBatch(toSend);
                        }
                    }
                    if (batch.length > 0)
                        await onBatch(batch);
                    return total;
                },
                getTableColumns: async (t) => {
                    const safe = validateSafeIdentifier(t);
                    const res = await snapQuery(`PRAGMA table_info("${safe}")`);
                    return res.rows.map((r) => String(r.name));
                },
                tableExists: async (t, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await snapQuery("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", [full]);
                    return res.rows.length > 0;
                },
                columnExists: async (t, c, o) => {
                    const cols = await snapAdapter.getTableColumns(this.resolveTableName(t, o));
                    return cols.includes(c);
                },
                indexExists: async (t, i, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await snapQuery("SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name = ? LIMIT 1", [full, i]);
                    return res.rows.length > 0;
                },
                foreignKeyExists: async (t, f, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await snapQuery("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", [full]);
                    return Boolean(res.rows[0]?.sql && res.rows[0].sql.includes(f));
                },
                constraintExists: async (t, c, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await snapQuery("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", [full]);
                    return Boolean(res.rows[0]?.sql && res.rows[0].sql.includes(c));
                },
                exportSchemaDdl: async (t) => {
                    const safe = validateSafeIdentifier(t);
                    const res = await snapQuery("SELECT sql FROM sqlite_master WHERE type IN ('table','index') AND tbl_name = ? AND sql IS NOT NULL", [safe]);
                    return res.rows.map((r) => String(r.sql)).join(';\n');
                },
                listIndexes: async (t) => {
                    const sql = t
                        ? "SELECT name, tbl_name AS tableName, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name = ? ORDER BY name"
                        : "SELECT name, tbl_name AS tableName, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name";
                    const res = await snapQuery(sql, t ? [validateSafeIdentifier(t)] : []);
                    return res.rows;
                },
                listViews: async () => {
                    const res = await snapQuery("SELECT name, COALESCE(sql, '') AS sql FROM sqlite_master WHERE type = 'view' ORDER BY name");
                    const rows = res.rows.map((r) => ({ name: String(r.name), sql: String(r.sql) }));
                    return this.prefix ? rows.filter((v) => v.name.startsWith(this.prefix)) : rows;
                },
                checkCompatibility: (p, k) => this.checkCompatibility(p, k),
                beginTransaction: async () => { },
                commit: async () => { },
                rollback: async () => { },
                withTransaction: async (nested) => nested(snapAdapter),
                withConsistentSnapshot: async (nested) => nested(snapAdapter),
                close: async () => {
                    closeOnce();
                },
            };
            const result = await fn(snapAdapter);
            if (!closed) {
                snapDb.exec('COMMIT;');
            }
            return result;
        }
        catch (err) {
            if (!closed) {
                try {
                    snapDb.exec('ROLLBACK;');
                }
                catch { }
            }
            throw err;
        }
        finally {
            closeOnce();
        }
    }
    async beginTransaction() {
        if (this.inTransaction)
            return;
        this.db.exec('BEGIN IMMEDIATE;');
        this.inTransaction = true;
    }
    async commit() {
        if (!this.inTransaction)
            return;
        this.db.exec('COMMIT;');
        this.inTransaction = false;
    }
    async rollback() {
        if (!this.inTransaction)
            return;
        this.db.exec('ROLLBACK;');
        this.inTransaction = false;
    }
    async close() {
        if (this.inTransaction) {
            try {
                this.db.exec('ROLLBACK;');
            }
            catch {
                // Ignore
            }
            this.inTransaction = false;
        }
        this.db.close();
    }
}
