import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { validateSafeIdentifier, validateTablePrefix, } from './types.js';
import { parseDbServerVersion } from './schema-helpers.js';
function normalizeMariaParam(val) {
    if (val === undefined)
        return null;
    if (typeof val === 'boolean')
        return val ? 1 : 0;
    if (val instanceof Date)
        return val.toISOString();
    if (typeof val === 'bigint') {
        const asNum = Number(val);
        return Number.isSafeInteger(asNum) ? asNum : val.toString();
    }
    return val;
}
export class MariaDbAdapter {
    driver = 'mariadb';
    prefix;
    pool;
    config;
    txConnection = null;
    constructor(config) {
        this.config = config;
        this.prefix = validateTablePrefix(config.prefix || 'bh_');
        const ssl = config.tls
            ? { rejectUnauthorized: config.tlsRejectUnauthorized !== false }
            : undefined;
        const rawPool = Number(process.env.BH_DB_POOL_SIZE);
        const rawQueue = Number(process.env.BH_DB_QUEUE_LIMIT);
        const rawTimeout = Number(process.env.BH_DB_CONNECT_TIMEOUT_MS);
        const connectionLimit = Number.isFinite(rawPool) ? Math.max(2, Math.min(100, rawPool)) : 16;
        const queueLimit = Number.isFinite(rawQueue) ? Math.max(0, Math.min(500, rawQueue)) : 100;
        const connectTimeout = Number.isFinite(rawTimeout) ? Math.max(1000, Math.min(30000, rawTimeout)) : 8000;
        this.pool = mysql.createPool({
            host: config.host || '127.0.0.1',
            port: config.port || 3306,
            database: config.database,
            user: config.user,
            password: config.password,
            charset: 'utf8mb4',
            waitForConnections: true,
            connectionLimit,
            queueLimit,
            connectTimeout,
            enableKeepAlive: true,
            keepAliveInitialDelay: 10000,
            multipleStatements: false,
            timezone: 'Z',
            ...(ssl ? { ssl } : {}),
        });
    }
    table(name) {
        return validateSafeIdentifier(`${this.prefix}${name}`);
    }
    resolveTableName(tableName, options) {
        return options?.prefixed ? validateSafeIdentifier(tableName) : this.table(tableName);
    }
    async query(sql, params = []) {
        const executor = this.txConnection ?? this.pool;
        const normParams = params.map(normalizeMariaParam);
        const [result] = await executor.execute(sql, normParams);
        if (Array.isArray(result)) {
            return {
                rows: result,
                affectedRows: 0,
                insertId: null,
            };
        }
        const header = result;
        return {
            rows: [],
            affectedRows: header.affectedRows ?? 0,
            insertId: header.insertId ?? null,
        };
    }
    async executeDdl(sql) {
        const executor = this.txConnection ?? this.pool;
        await executor.query(sql);
    }
    async ping() {
        const start = Date.now();
        const res = await this.query('SELECT VERSION() AS ver');
        return {
            ok: true,
            latencyMs: Date.now() - start,
            version: String(res.rows[0]?.ver || 'unknown'),
        };
    }
    async listTables() {
        const res = await this.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
        return res.rows.map((r) => String(r.name));
    }
    async dumpTableRows(tableName) {
        const safe = validateSafeIdentifier(tableName);
        const res = await this.query(`SELECT * FROM \`${safe}\``);
        return res.rows;
    }
    async streamTableRows(tableName, batchSize, onBatch) {
        const safe = validateSafeIdentifier(tableName);
        const size = Math.max(50, Math.min(batchSize || 1000, 10000));
        // Detect single-column PRIMARY KEY for O(n) keyset pagination (no quadratic OFFSET slowdown)
        let singlePk = null;
        try {
            const pkRes = await this.query(`SELECT COLUMN_NAME AS col
           FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'
          ORDER BY ORDINAL_POSITION`, [safe]);
            if (pkRes.rows.length === 1 && pkRes.rows[0]?.col) {
                singlePk = validateSafeIdentifier(String(pkRes.rows[0].col));
            }
        }
        catch {
            singlePk = null;
        }
        let total = 0;
        if (singlePk) {
            let lastKey = null;
            while (true) {
                const res = lastKey === null
                    ? await this.query(`SELECT * FROM \`${safe}\` ORDER BY \`${singlePk}\` ASC LIMIT ${size}`)
                    : await this.query(`SELECT * FROM \`${safe}\` WHERE \`${singlePk}\` > ? ORDER BY \`${singlePk}\` ASC LIMIT ${size}`, [lastKey]);
                if (res.rows.length === 0)
                    break;
                const lastRow = res.rows[res.rows.length - 1];
                lastKey = lastRow[singlePk];
                total += res.rows.length;
                await onBatch(res.rows);
                if (res.rows.length < size)
                    break;
            }
            return total;
        }
        // Fallback for composite-PK or keyless tables: bounded LIMIT/OFFSET
        let offset = 0;
        while (true) {
            const res = await this.query(`SELECT * FROM \`${safe}\` LIMIT ${size} OFFSET ${offset}`);
            if (res.rows.length === 0)
                break;
            total += res.rows.length;
            await onBatch(res.rows);
            if (res.rows.length < size)
                break;
            offset += res.rows.length;
        }
        return total;
    }
    async getTableColumns(tableName) {
        const safe = validateSafeIdentifier(tableName);
        const res = await this.query('SELECT COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [safe]);
        return res.rows.map((r) => String(r.col));
    }
    async tableExists(tableName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const res = await this.query(`SELECT 1 AS found
         FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = ?
        LIMIT 1`, [fullTable]);
        return res.rows.length > 0;
    }
    async columnExists(tableName, columnName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const safeCol = validateSafeIdentifier(columnName);
        const res = await this.query(`SELECT 1 AS found
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = ?
          AND COLUMN_NAME = ?
        LIMIT 1`, [fullTable, safeCol]);
        return res.rows.length > 0;
    }
    async indexExists(tableName, indexName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const safeIdx = validateSafeIdentifier(indexName);
        const res = await this.query(`SELECT 1 AS found
         FROM information_schema.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = ?
          AND INDEX_NAME = ?
        LIMIT 1`, [fullTable, safeIdx]);
        return res.rows.length > 0;
    }
    async foreignKeyExists(tableName, fkName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const safeFk = validateSafeIdentifier(fkName);
        const res = await this.query(`SELECT 1 AS found
         FROM information_schema.TABLE_CONSTRAINTS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = ?
          AND CONSTRAINT_NAME = ?
          AND CONSTRAINT_TYPE = 'FOREIGN KEY'
        LIMIT 1`, [fullTable, safeFk]);
        return res.rows.length > 0;
    }
    async constraintExists(tableName, constraintName, options) {
        const fullTable = this.resolveTableName(tableName, options);
        const safeName = validateSafeIdentifier(constraintName);
        const res = await this.query(`SELECT 1 AS found
         FROM information_schema.TABLE_CONSTRAINTS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = ?
          AND CONSTRAINT_NAME = ?
        LIMIT 1`, [fullTable, safeName]);
        return res.rows.length > 0;
    }
    async exportSchemaDdl(tableName) {
        const safe = validateSafeIdentifier(tableName);
        const [rows] = await this.pool.query(`SHOW CREATE TABLE \`${safe}\``);
        const row = rows[0];
        return String(row?.['Create Table'] || '');
    }
    async listIndexes(tableName) {
        const params = [];
        let sql = `SELECT DISTINCT INDEX_NAME AS name, TABLE_NAME AS tbl
                 FROM information_schema.STATISTICS
                WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME <> 'PRIMARY'`;
        if (tableName) {
            sql += ` AND TABLE_NAME = ?`;
            params.push(validateSafeIdentifier(tableName));
        }
        sql += ` ORDER BY TABLE_NAME ASC, INDEX_NAME ASC`;
        const res = await this.query(sql, params);
        return res.rows.map((r) => ({
            name: String(r.name),
            tableName: String(r.tbl),
            sql: '',
        }));
    }
    async listViews() {
        const res = await this.query("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'VIEW' ORDER BY TABLE_NAME");
        const out = [];
        for (const r of res.rows) {
            const safe = validateSafeIdentifier(String(r.name));
            const [rows] = await this.pool.query(`SHOW CREATE VIEW \`${safe}\``);
            const row = rows[0];
            const ddl = String(row?.['Create View'] || '');
            if (ddl)
                out.push({ name: safe, sql: ddl });
        }
        return out;
    }
    async checkCompatibility(requiredPrefix, knownCmsTables) {
        const cleanPrefix = validateTablePrefix(requiredPrefix);
        const ping = await this.ping();
        const parsedVer = parseDbServerVersion(ping.version);
        const warnings = [];
        if (!parsedVer.recommendedMet) {
            warnings.push(`${parsedVer.engine} ${ping.version} detected; MariaDB 10.6+ or MySQL 8.0+ is recommended for enterprise deployments.`);
        }
        const engineRows = await this.query(`SELECT SUPPORT AS support FROM information_schema.ENGINES WHERE ENGINE = ? LIMIT 1`, ['InnoDB']);
        const innoSupport = String(engineRows.rows[0]?.support || '').toUpperCase();
        const innoDbSupported = innoSupport === 'YES' || innoSupport === 'DEFAULT';
        const charsetRows = await this.query(`SELECT CHARACTER_SET_NAME AS cs FROM information_schema.CHARACTER_SETS WHERE CHARACTER_SET_NAME = ? LIMIT 1`, ['utf8mb4']);
        const utf8mb4Supported = charsetRows.rows.length > 0;
        const collationRows = await this.query(`SELECT COLLATION_NAME AS col FROM information_schema.COLLATIONS WHERE COLLATION_NAME = ? LIMIT 1`, ['utf8mb4_unicode_ci']);
        const collationSupported = collationRows.rows.length > 0;
        if (utf8mb4Supported && !collationSupported) {
            warnings.push('Collation utf8mb4_unicode_ci was not listed in information_schema.COLLATIONS.');
        }
        let preparedStatementsOk = false;
        try {
            const psRes = await this.query('SELECT ? AS probe_val, ? AS probe_num', ['bh_ok', 42]);
            preparedStatementsOk =
                psRes.rows[0]?.probe_val === 'bh_ok' && Number(psRes.rows[0]?.probe_num) === 42;
        }
        catch {
            preparedStatementsOk = false;
        }
        const existingTables = await this.listTables();
        const expectedPrefixed = new Set(knownCmsTables.map((t) => `${cleanPrefix}${t}`));
        const hasConflicts = existingTables.some((t) => expectedPrefixed.has(t));
        // Inspect partial/failed vs completed CMS installation state under requiredPrefix
        const migTable = validateSafeIdentifier(`${cleanPrefix}schema_migrations`);
        const instTable = validateSafeIdentifier(`${cleanPrefix}installations`);
        let appliedMigrations = [];
        let failedMigrations = [];
        let existingCompletedInstall = false;
        if (await this.tableExists(migTable, { prefixed: true })) {
            try {
                const migRows = await this.query(`SELECT id, status, error_message FROM \`${migTable}\` ORDER BY id ASC`);
                appliedMigrations = migRows.rows.filter((r) => r.status === 'applied').map((r) => r.id);
                failedMigrations = migRows.rows
                    .filter((r) => r.status === 'failed')
                    .map((r) => ({ id: r.id, error: r.error_message || null }));
            }
            catch {
                // Ignore if table schema differs
            }
        }
        if (await this.tableExists(instTable, { prefixed: true })) {
            try {
                const instRows = await this.query(`SELECT status FROM \`${instTable}\` WHERE status = 'installed' LIMIT 1`);
                existingCompletedInstall = instRows.rows.length > 0;
            }
            catch {
                existingCompletedInstall = false;
            }
        }
        const partialInstallDetected = !existingCompletedInstall && (hasConflicts || appliedMigrations.length > 0 || failedMigrations.length > 0);
        if (partialInstallDetected) {
            warnings.push(failedMigrations.length > 0
                ? `Incomplete installation detected (${failedMigrations.map((f) => f.id).join(', ')} failed previously). Retrying installation will safely resume without deleting existing data.`
                : 'Partial BasketHunt schema tables detected without a completed installation record. Installer can resume safely.');
        }
        // Probe CREATE / ALTER / ADD INDEX / INSERT / DROP permissions on a short-lived temp table
        const probeName = validateSafeIdentifier(`_bh_probe_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`);
        let canCreateTable = false;
        let canAlterTable = false;
        let canInsert = false;
        let canDropTable = false;
        try {
            await this.executeDdl(`CREATE TABLE \`${probeName}\` (id INT PRIMARY KEY, val VARCHAR(16)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            canCreateTable = true;
            await this.executeDdl(`ALTER TABLE \`${probeName}\` ADD COLUMN probe_extra VARCHAR(32) NULL, ADD INDEX idx_probe_val (val)`);
            const colOk = await this.columnExists(probeName, 'probe_extra', { prefixed: true });
            const idxOk = await this.indexExists(probeName, 'idx_probe_val', { prefixed: true });
            canAlterTable = colOk && idxOk;
            await this.query(`INSERT INTO \`${probeName}\` (id, val, probe_extra) VALUES (?, ?, ?)`, [
                1,
                'ok',
                'verified',
            ]);
            canInsert = true;
            await this.executeDdl(`DROP TABLE \`${probeName}\``);
            canDropTable = true;
        }
        catch {
            try {
                await this.executeDdl(`DROP TABLE IF EXISTS \`${probeName}\``);
            }
            catch {
                // Ignore cleanup failure
            }
        }
        return {
            driver: 'mariadb',
            engine: parsedVer.engine,
            version: ping.version,
            serverInfo: `${parsedVer.engine} ${ping.version} (${this.config.host}:${this.config.port})`,
            minVersionMet: parsedVer.minVersionMet,
            utf8mb4Supported,
            collationSupported,
            innoDbSupported,
            preparedStatementsOk,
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
        const conn = await this.pool.getConnection();
        let released = false;
        const releaseOnce = () => {
            if (!released) {
                released = true;
                conn.release();
            }
        };
        await conn.beginTransaction();
        // Create an isolated adapter view bound exclusively to this connection (DB-01)
        const txAdapter = {
            driver: this.driver,
            prefix: this.prefix,
            table: (name) => this.table(name),
            query: async (sql, params = []) => {
                const normParams = params.map(normalizeMariaParam);
                const [result] = await conn.execute(sql, normParams);
                if (Array.isArray(result)) {
                    return { rows: result, affectedRows: 0, insertId: null };
                }
                const header = result;
                return { rows: [], affectedRows: header.affectedRows ?? 0, insertId: header.insertId ?? null };
            },
            executeDdl: async (sql) => {
                await conn.query(sql);
            },
            ping: () => this.ping(),
            listTables: () => this.listTables(),
            dumpTableRows: (t) => this.dumpTableRows(t),
            streamTableRows: (t, b, fn) => this.streamTableRows(t, b, fn),
            getTableColumns: (t) => this.getTableColumns(t),
            tableExists: (t, o) => this.tableExists(t, o),
            columnExists: (t, c, o) => this.columnExists(t, c, o),
            indexExists: (t, i, o) => this.indexExists(t, i, o),
            foreignKeyExists: (t, f, o) => this.foreignKeyExists(t, f, o),
            constraintExists: (t, c, o) => this.constraintExists(t, c, o),
            exportSchemaDdl: (t) => this.exportSchemaDdl(t),
            listIndexes: (t) => this.listIndexes(t),
            listViews: () => this.listViews(),
            checkCompatibility: (p, k) => this.checkCompatibility(p, k),
            beginTransaction: async () => { },
            commit: async () => { },
            rollback: async () => { },
            withTransaction: async (nested) => nested(txAdapter),
            close: async () => { },
        };
        try {
            const result = await fn(txAdapter);
            await conn.commit();
            return result;
        }
        catch (err) {
            try {
                await conn.rollback();
            }
            catch {
                // Ignore rollback failure after original error
            }
            throw err;
        }
        finally {
            releaseOnce();
        }
    }
    async withConsistentSnapshot(fn) {
        const conn = await this.pool.getConnection();
        let released = false;
        let closedByCaller = false;
        const releaseOnce = () => {
            if (!released) {
                released = true;
                try {
                    if (closedByCaller)
                        conn.destroy();
                    else
                        conn.release();
                }
                catch {
                    try {
                        conn.destroy();
                    }
                    catch { }
                }
            }
        };
        const runQuery = async (sql, params = []) => {
            const normParams = params.map(normalizeMariaParam);
            const [result] = await conn.execute(sql, normParams);
            if (Array.isArray(result)) {
                return { rows: result, affectedRows: 0, insertId: null };
            }
            const header = result;
            return { rows: [], affectedRows: header.affectedRows ?? 0, insertId: header.insertId ?? null };
        };
        const snapStreamTableRows = async (tableName, batchSize, onBatch) => {
            const safe = validateSafeIdentifier(tableName);
            const size = Math.max(50, Math.min(batchSize || 500, 10000));
            let singlePk = null;
            const pkRes = await runQuery(`SELECT COLUMN_NAME AS col
           FROM information_schema.KEY_COLUMN_USAGE
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY'
          ORDER BY ORDINAL_POSITION`, [safe]);
            if (pkRes.rows.length === 1 && pkRes.rows[0]?.col) {
                singlePk = validateSafeIdentifier(String(pkRes.rows[0].col));
            }
            let total = 0;
            if (singlePk) {
                let lastKey = null;
                while (true) {
                    const res = lastKey === null
                        ? await runQuery(`SELECT * FROM \`${safe}\` ORDER BY \`${singlePk}\` ASC LIMIT ${size}`)
                        : await runQuery(`SELECT * FROM \`${safe}\` WHERE \`${singlePk}\` > ? ORDER BY \`${singlePk}\` ASC LIMIT ${size}`, [lastKey]);
                    if (res.rows.length === 0)
                        break;
                    lastKey = res.rows[res.rows.length - 1][singlePk];
                    total += res.rows.length;
                    await onBatch(res.rows);
                    if (res.rows.length < size)
                        break;
                }
                return total;
            }
            let offset = 0;
            while (true) {
                const res = await runQuery(`SELECT * FROM \`${safe}\` LIMIT ${size} OFFSET ${offset}`);
                if (res.rows.length === 0)
                    break;
                total += res.rows.length;
                await onBatch(res.rows);
                if (res.rows.length < size)
                    break;
                offset += res.rows.length;
            }
            return total;
        };
        try {
            // Reserve this exact pooled connection for a true InnoDB MVCC consistent snapshot.
            // Any failure MUST propagate loudly (never silently continue without a snapshot).
            await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');
            const snapAdapter = {
                driver: this.driver,
                prefix: this.prefix,
                table: (name) => this.table(name),
                query: runQuery,
                executeDdl: async (sql) => {
                    await conn.query(sql);
                },
                ping: async () => {
                    const t0 = Date.now();
                    const res = await runQuery('SELECT VERSION() AS v');
                    return { ok: true, latencyMs: Date.now() - t0, version: String(res.rows[0]?.v || 'unknown') };
                },
                listTables: async () => {
                    const res = await runQuery("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
                    const rows = res.rows.map((r) => String(r.name));
                    return this.prefix ? rows.filter((t) => t.startsWith(this.prefix)) : rows;
                },
                dumpTableRows: async (t) => {
                    const safe = validateSafeIdentifier(t);
                    return (await runQuery(`SELECT * FROM \`${safe}\``)).rows;
                },
                streamTableRows: snapStreamTableRows,
                getTableColumns: async (t) => {
                    const safe = validateSafeIdentifier(t);
                    const res = await runQuery('SELECT COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [safe]);
                    return res.rows.map((r) => String(r.col));
                },
                tableExists: async (t, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await runQuery("SELECT 1 AS found FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE' LIMIT 1", [full]);
                    return res.rows.length > 0;
                },
                columnExists: async (t, c, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await runQuery('SELECT 1 AS found FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1', [full, c]);
                    return res.rows.length > 0;
                },
                indexExists: async (t, i, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await runQuery('SELECT 1 AS found FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1', [full, i]);
                    return res.rows.length > 0;
                },
                foreignKeyExists: async (t, f, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await runQuery("SELECT 1 AS found FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY' LIMIT 1", [full, f]);
                    return res.rows.length > 0;
                },
                constraintExists: async (t, c, o) => {
                    const full = this.resolveTableName(t, o);
                    const res = await runQuery('SELECT 1 AS found FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? LIMIT 1', [full, c]);
                    return res.rows.length > 0;
                },
                exportSchemaDdl: async (t) => {
                    const safe = validateSafeIdentifier(t);
                    const [rows] = await conn.query(`SHOW CREATE TABLE \`${safe}\``);
                    const first = Array.isArray(rows) ? rows[0] : undefined;
                    return String(first?.['Create Table'] || first?.['Create View'] || '');
                },
                listIndexes: async (t) => {
                    const sql = t
                        ? "SELECT TABLE_NAME AS tableName, INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME <> 'PRIMARY' AND TABLE_NAME = ? GROUP BY TABLE_NAME, INDEX_NAME"
                        : "SELECT TABLE_NAME AS tableName, INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME <> 'PRIMARY' GROUP BY TABLE_NAME, INDEX_NAME";
                    const res = await runQuery(sql, t ? [validateSafeIdentifier(t)] : []);
                    return res.rows.map((r) => ({ name: String(r.name), tableName: String(r.tableName), sql: '' }));
                },
                listViews: async () => {
                    const res = await runQuery('SELECT TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME');
                    const out = [];
                    for (const v of res.rows) {
                        const safe = validateSafeIdentifier(String(v.name));
                        if (this.prefix && !safe.startsWith(this.prefix))
                            continue;
                        const [vr] = await conn.query(`SHOW CREATE VIEW \`${safe}\``);
                        const first = Array.isArray(vr) ? vr[0] : undefined;
                        out.push({ name: safe, sql: String(first?.['Create View'] || '') });
                    }
                    return out;
                },
                checkCompatibility: (p, k) => this.checkCompatibility(p, k),
                beginTransaction: async () => { },
                commit: async () => { },
                rollback: async () => { },
                withTransaction: async (nested) => nested(snapAdapter),
                withConsistentSnapshot: async (nested) => nested(snapAdapter),
                close: async () => {
                    closedByCaller = true;
                    conn.destroy();
                },
            };
            const result = await fn(snapAdapter);
            if (!closedByCaller) {
                await conn.commit();
            }
            return result;
        }
        catch (err) {
            if (!closedByCaller) {
                try {
                    await conn.rollback();
                }
                catch { }
            }
            throw err;
        }
        finally {
            releaseOnce();
        }
    }
    async beginTransaction() {
        if (this.txConnection)
            return;
        const conn = await this.pool.getConnection();
        await conn.beginTransaction();
        this.txConnection = conn;
    }
    async commit() {
        if (!this.txConnection)
            return;
        try {
            await this.txConnection.commit();
        }
        finally {
            this.txConnection.release();
            this.txConnection = null;
        }
    }
    async rollback() {
        if (!this.txConnection)
            return;
        try {
            await this.txConnection.rollback();
        }
        finally {
            this.txConnection.release();
            this.txConnection = null;
        }
    }
    async close() {
        if (this.txConnection) {
            this.txConnection.release();
            this.txConnection = null;
        }
        await this.pool.end();
    }
}
