import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  type DatabaseAdapter,
  type DbCompatibilityInfo,
  type DbConfig,
  type QueryResult,
  type TableLookupOptions,
  validateSafeIdentifier,
  validateTablePrefix,
} from './types.js';

type SqliteStatement = {
  all: (...params: unknown[]) => Record<string, unknown>[];
  iterate?: (...params: unknown[]) => IterableIterator<Record<string, unknown>>;
  run: (...params: unknown[]) => { changes: number; lastInsertRowid: number | bigint };
};

type SqliteDatabase = {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
};

const require = createRequire(import.meta.url);

function openSqlite(filePath: string): { db: SqliteDatabase; version: string } {
  if (filePath !== ':memory:') {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o750 });
  }
  // Load Node.js built-in node:sqlite (available in Node 22.5+)
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDatabase };
  const db = new mod.DatabaseSync(filePath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA cache_size = -16384;');
  db.exec('PRAGMA temp_store = MEMORY;');
  if (filePath !== ':memory:') {
    if (process.env.BH_SQLITE_WAL === 'true') {
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
    } else {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Ignore if not currently in WAL mode
      }
      db.exec('PRAGMA journal_mode = DELETE;');
      db.exec('PRAGMA synchronous = FULL;');
    }
  }
  const row = db.prepare('SELECT sqlite_version() AS ver').all()[0];
  return { db, version: String(row?.ver || 'unknown') };
}

function normalizeParam(val: unknown): unknown {
  if (val === undefined) return null;
  if (typeof val === 'boolean') return val ? 1 : 0;
  if (val instanceof Date) return val.toISOString();
  return val;
}

export class SqliteAdapter implements DatabaseAdapter {
  public readonly driver = 'sqlite' as const;
  public readonly prefix: string;
  private readonly db: SqliteDatabase;
  private readonly version: string;
  private readonly filePath: string;
  private inTransaction = false;
  private txQueue: Promise<void> = Promise.resolve();

  constructor(config: DbConfig) {
    this.prefix = validateTablePrefix(config.prefix || 'bh_');
    this.filePath = config.sqlitePath || ':memory:';
    const opened = openSqlite(this.filePath);
    this.db = opened.db;
    this.version = opened.version;
  }

  public table(name: string): string {
    return validateSafeIdentifier(`${this.prefix}${name}`);
  }

  private resolveTableName(tableName: string, options?: TableLookupOptions): string {
    return options?.prefixed ? validateSafeIdentifier(tableName) : this.table(tableName);
  }

  public async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> {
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
    if (
      stripped.startsWith('SELECT') ||
      stripped.startsWith('PRAGMA') ||
      stripped.startsWith('WITH') ||
      stripped.startsWith('EXPLAIN') ||
      /\bRETURNING\b/.test(unquoted)
    ) {
      const rows = stmt.all(...normParams) as T[];
      return { rows, affectedRows: 0, insertId: null };
    }
    const res = stmt.run(...normParams);
    return {
      rows: [],
      affectedRows: Number(res.changes ?? 0),
      insertId: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : null,
    };
  }

  public async executeDdl(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  public async ping(): Promise<{ ok: boolean; latencyMs: number; version: string }> {
    const start = Date.now();
    try {
      const row = this.db.prepare('SELECT 1 AS ok').all()[0];
      const ok = Number(row?.ok || 0) === 1;
      return {
        ok,
        latencyMs: Date.now() - start,
        version: `SQLite ${this.version}`,
      };
    } catch {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        version: `SQLite ${this.version} (disconnected)`,
      };
    }
  }

  public async listTables(): Promise<string[]> {
    const res = await this.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    return res.rows.map((r) => String(r.name));
  }

  public async dumpTableRows(tableName: string): Promise<Record<string, unknown>[]> {
    const safe = validateSafeIdentifier(tableName);
    const res = await this.query<Record<string, unknown>>(`SELECT * FROM "${safe}"`);
    return res.rows;
  }

  public async streamTableRows(
    tableName: string,
    batchSize: number,
    onBatch: (rows: Record<string, unknown>[]) => Promise<void> | void
  ): Promise<number> {
    const safe = validateSafeIdentifier(tableName);
    const size = Math.max(50, Math.min(batchSize || 1000, 10000));
    const stmt = this.db.prepare(`SELECT * FROM "${safe}"`);
    const iter = typeof stmt.iterate === 'function' ? stmt.iterate() : stmt.all();
    let batch: Record<string, unknown>[] = [];
    let total = 0;
    for (const row of iter) {
      batch.push(row as Record<string, unknown>);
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

  public async getTableColumns(tableName: string): Promise<string[]> {
    const safe = validateSafeIdentifier(tableName);
    const res = await this.query<{ name: string }>(`PRAGMA table_info("${safe}")`);
    return res.rows.map((r) => String(r.name));
  }

  public async tableExists(tableName: string, options?: TableLookupOptions): Promise<boolean> {
    const fullTable = this.resolveTableName(tableName, options);
    const res = await this.query<{ found: number }>(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      [fullTable]
    );
    return res.rows.length > 0;
  }

  public async columnExists(
    tableName: string,
    columnName: string,
    options?: TableLookupOptions
  ): Promise<boolean> {
    const fullTable = this.resolveTableName(tableName, options);
    const safeCol = validateSafeIdentifier(columnName).toLowerCase();
    if (!(await this.tableExists(fullTable, { prefixed: true }))) {
      return false;
    }
    const res = await this.query<{ name: string }>(`PRAGMA table_info("${fullTable}")`);
    return res.rows.some((r) => String(r.name || '').toLowerCase() === safeCol);
  }

  public async indexExists(
    tableName: string,
    indexName: string,
    options?: TableLookupOptions
  ): Promise<boolean> {
    const fullTable = this.resolveTableName(tableName, options);
    const safeIdx = validateSafeIdentifier(indexName).toLowerCase();
    if (!(await this.tableExists(fullTable, { prefixed: true }))) {
      return false;
    }
    const res = await this.query<{ name: string }>(`PRAGMA index_list("${fullTable}")`);
    return res.rows.some((r) => String(r.name || '').toLowerCase() === safeIdx);
  }

  public async foreignKeyExists(
    tableName: string,
    fkName: string,
    options?: TableLookupOptions
  ): Promise<boolean> {
    const fullTable = this.resolveTableName(tableName, options);
    const safeFk = validateSafeIdentifier(fkName);
    const res = await this.query<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      [fullTable]
    );
    const ddl = String(res.rows[0]?.sql || '');
    if (!ddl) return false;
    const namedPattern = new RegExp(`CONSTRAINT\\s+["\`[]?${safeFk}["\`\\]]?\\s+FOREIGN\\s+KEY\\b`, 'i');
    if (namedPattern.test(ddl)) return true;
    return false;
  }

  public async constraintExists(
    tableName: string,
    constraintName: string,
    options?: TableLookupOptions
  ): Promise<boolean> {
    const fullTable = this.resolveTableName(tableName, options);
    const safeName = validateSafeIdentifier(constraintName);
    const res = await this.query<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
      [fullTable]
    );
    const ddl = String(res.rows[0]?.sql || '');
    if (!ddl) return false;
    const namedPattern = new RegExp(`CONSTRAINT\\s+["\`[]?${safeName}["\`\\]]?\\b`, 'i');
    if (namedPattern.test(ddl)) return true;
    return this.indexExists(fullTable, safeName, { prefixed: true });
  }

  public async exportSchemaDdl(tableName: string): Promise<string> {
    const safe = validateSafeIdentifier(tableName);
    const tblRes = await this.query<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name = ?",
      [safe]
    );
    const tableSql = String(tblRes.rows[0]?.sql || '').trim();
    if (!tableSql) return '';

    const objRes = await this.query<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY CASE type WHEN 'index' THEN 0 ELSE 1 END, name ASC",
      [safe]
    );
    const statements = [tableSql, ...objRes.rows.map((r) => String(r.sql || '').trim()).filter(Boolean)].map((stmt) =>
      stmt.endsWith(';') ? stmt : `${stmt};`
    );
    return statements.join('\n');
  }

  public async listIndexes(tableName?: string): Promise<Array<{ name: string; tableName: string; sql: string }>> {
    if (tableName) {
      const safe = validateSafeIdentifier(tableName);
      const res = await this.query<{ name: string; tbl_name: string; sql: string }>(
        "SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name ASC",
        [safe]
      );
      return res.rows.map((r) => ({
        name: String(r.name),
        tableName: String(r.tbl_name),
        sql: String(r.sql || ''),
      }));
    }
    const res = await this.query<{ name: string; tbl_name: string; sql: string }>(
      "SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY tbl_name ASC, name ASC"
    );
    return res.rows.map((r) => ({
      name: String(r.name),
      tableName: String(r.tbl_name),
      sql: String(r.sql || ''),
    }));
  }

  public async listViews(): Promise<Array<{ name: string; sql: string }>> {
    const res = await this.query<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type='view' AND sql IS NOT NULL ORDER BY name ASC"
    );
    return res.rows.map((r) => ({
      name: String(r.name),
      sql: String(r.sql || ''),
    }));
  }

  public async checkCompatibility(
    requiredPrefix: string,
    knownCmsTables: string[]
  ): Promise<DbCompatibilityInfo> {
    const cleanPrefix = validateTablePrefix(requiredPrefix);
    const existingTables = await this.listTables();
    const expected = new Set(knownCmsTables.map((t) => `${cleanPrefix}${t}`));
    const hasConflicts = existingTables.some((t) => expected.has(t));
    const warnings: string[] = [];

    const migTable = validateSafeIdentifier(`${cleanPrefix}schema_migrations`);
    const instTable = validateSafeIdentifier(`${cleanPrefix}installations`);
    let appliedMigrations: string[] = [];
    let failedMigrations: Array<{ id: string; error: string | null }> = [];
    let existingCompletedInstall = false;

    if (await this.tableExists(migTable, { prefixed: true })) {
      try {
        const migRows = await this.query<{ id: string; status: string; error_message: string | null }>(
          `SELECT id, status, error_message FROM "${migTable}" ORDER BY id ASC`
        );
        appliedMigrations = migRows.rows.filter((r) => r.status === 'applied').map((r) => r.id);
        failedMigrations = migRows.rows
          .filter((r) => r.status === 'failed')
          .map((r) => ({ id: r.id, error: r.error_message || null }));
      } catch {
        // Ignore
      }
    }

    if (await this.tableExists(instTable, { prefixed: true })) {
      try {
        const instRows = await this.query<{ status: string }>(
          `SELECT status FROM "${instTable}" WHERE status = 'installed' LIMIT 1`
        );
        existingCompletedInstall = instRows.rows.length > 0;
      } catch {
        existingCompletedInstall = false;
      }
    }

    const partialInstallDetected =
      !existingCompletedInstall && (hasConflicts || appliedMigrations.length > 0 || failedMigrations.length > 0);
    if (partialInstallDetected) {
      warnings.push('Incomplete CMS schema tables detected; installer can resume safely.');
    }

    const probeName = validateSafeIdentifier(
      `_bh_probe_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`
    );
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
    } catch {
      try {
        await this.executeDdl(`DROP TABLE IF EXISTS "${probeName}"`);
      } catch {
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

  public async withTransaction<T>(fn: (tx: DatabaseAdapter) => Promise<T>): Promise<T> {
    // Serialize transactions on the single SQLite connection so concurrent callers never interleave (DB-01).
    let release!: () => void;
    const prev = this.txQueue;
    this.txQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    this.db.exec('BEGIN IMMEDIATE;');
    this.inTransaction = true;
    const self = this;
    const txAdapter: DatabaseAdapter = {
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
      beginTransaction: async () => { /* already inside transaction */ },
      commit: async () => { /* managed by withTransaction */ },
      rollback: async () => { /* managed by withTransaction */ },
      withTransaction: async <R>(nested: (t: DatabaseAdapter) => Promise<R>) => nested(txAdapter),
      close: async () => { /* managed by withTransaction */ },
    };
    try {
      const result = await fn(txAdapter);
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    } finally {
      this.inTransaction = false;
      release();
    }
  }

  public async withConsistentSnapshot<T>(fn: (snapDb: DatabaseAdapter) => Promise<T>): Promise<T> {
    if (this.filePath === ':memory:') {
      return await fn(this);
    }
    // Check whether WAL mode is enabled. In WAL mode, a separate readOnly connection runs
    // concurrently alongside writers without blocking. In rollback-journal mode (DELETE),
    // serialize against writer transactions via txQueue so BEGIN never hits SQLITE_BUSY.
    let isWal = false;
    try {
      const jm = await this.query<{ journal_mode: string }>('PRAGMA journal_mode;');
      isWal = String(jm.rows[0]?.journal_mode || '').toLowerCase() === 'wal';
    } catch {
      isWal = false;
    }

    let releaseQueue: (() => void) | null = null;
    if (!isWal) {
      const prev = this.txQueue;
      this.txQueue = new Promise<void>((resolve) => {
        releaseQueue = resolve;
      });
      await prev;
    }

    const mod = require('node:sqlite') as { DatabaseSync: new (p: string, opts?: { readOnly?: boolean }) => SqliteDatabase };
    const snapDb = new mod.DatabaseSync(this.filePath, { readOnly: true });
    let closed = false;
    const closeOnce = () => {
      if (!closed) {
        closed = true;
        try { snapDb.close(); } catch {}
      }
      if (releaseQueue) {
        const fnRel = releaseQueue;
        releaseQueue = null;
        fnRel();
      }
    };

    const snapQuery = async <R = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<QueryResult<R>> => {
      const trimmed = sql.trim().toUpperCase();
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.startsWith('WITH')) {
        const stmt = snapDb.prepare(sql);
        const rows = stmt.all(...(params as never[])) as R[];
        return { rows, affectedRows: 0, insertId: null };
      }
      throw new Error(`Read-only consistent snapshot connection rejected non-read statement: ${sql.slice(0, 60)}`);
    };

    try {
      snapDb.exec('PRAGMA busy_timeout = 5000;');
      // Acquires a true isolated WAL point-in-time read snapshot on this separate connection.
      // Any failure propagates loudly; concurrent writes on the primary writer handle continue unimpeded.
      snapDb.exec('BEGIN;');

      const snapAdapter: DatabaseAdapter = {
        driver: this.driver,
        prefix: this.prefix,
        table: (name) => this.table(name),
        query: snapQuery,
        executeDdl: async () => {
          throw new Error('Read-only consistent snapshot connection does not permit DDL.');
        },
        ping: async () => {
          const t0 = Date.now();
          const res = await snapQuery<{ v: string }>('SELECT sqlite_version() AS v');
          return { ok: true, latencyMs: Date.now() - t0, version: String(res.rows[0]?.v || 'unknown') };
        },
        listTables: async () => {
          const res = await snapQuery<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
          );
          const rows = res.rows.map((r) => String(r.name));
          return this.prefix ? rows.filter((t) => t.startsWith(this.prefix)) : rows;
        },
        dumpTableRows: async (t: string) => {
          const safe = validateSafeIdentifier(t);
          return (await snapQuery<Record<string, unknown>>(`SELECT * FROM "${safe}"`)).rows;
        },
        streamTableRows: async (tableName, batchSize, onBatch) => {
          const safe = validateSafeIdentifier(tableName);
          const size = Math.max(50, Math.min(batchSize || 500, 10000));
          const stmt = snapDb.prepare(`SELECT * FROM "${safe}"`);
          const iter = typeof stmt.iterate === 'function' ? stmt.iterate() : stmt.all();
          let batch: Record<string, unknown>[] = [];
          let total = 0;
          for (const row of iter) {
            batch.push(row as Record<string, unknown>);
            total++;
            if (batch.length >= size) {
              const toSend = batch;
              batch = [];
              await onBatch(toSend);
            }
          }
          if (batch.length > 0) await onBatch(batch);
          return total;
        },
        getTableColumns: async (t: string) => {
          const safe = validateSafeIdentifier(t);
          const res = await snapQuery<{ name: string }>(`PRAGMA table_info("${safe}")`);
          return res.rows.map((r) => String(r.name));
        },
        tableExists: async (t: string, o?: TableLookupOptions) => {
          const full = this.resolveTableName(t, o);
          const res = await snapQuery<{ found: number }>(
            "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
            [full]
          );
          return res.rows.length > 0;
        },
        columnExists: async (t: string, c: string, o?: TableLookupOptions) => {
          const cols = await snapAdapter.getTableColumns(this.resolveTableName(t, o));
          return cols.includes(c);
        },
        indexExists: async (t: string, i: string, o?: TableLookupOptions) => {
          const full = this.resolveTableName(t, o);
          const res = await snapQuery<{ found: number }>(
            "SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name = ? LIMIT 1",
            [full, i]
          );
          return res.rows.length > 0;
        },
        foreignKeyExists: async (t: string, f: string, o?: TableLookupOptions) => {
          const full = this.resolveTableName(t, o);
          const res = await snapQuery<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
            [full]
          );
          return Boolean(res.rows[0]?.sql && res.rows[0].sql.includes(f));
        },
        constraintExists: async (t: string, c: string, o?: TableLookupOptions) => {
          const full = this.resolveTableName(t, o);
          const res = await snapQuery<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
            [full]
          );
          return Boolean(res.rows[0]?.sql && res.rows[0].sql.includes(c));
        },
        exportSchemaDdl: async (t: string) => {
          const safe = validateSafeIdentifier(t);
          const res = await snapQuery<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE type IN ('table','index') AND tbl_name = ? AND sql IS NOT NULL",
            [safe]
          );
          return res.rows.map((r) => String(r.sql)).join(';\n');
        },
        listIndexes: async (t?: string) => {
          const sql = t
            ? "SELECT name, tbl_name AS tableName, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND tbl_name = ? ORDER BY name"
            : "SELECT name, tbl_name AS tableName, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name";
          const res = await snapQuery<{ name: string; tableName: string; sql: string }>(
            sql,
            t ? [validateSafeIdentifier(t)] : []
          );
          return res.rows;
        },
        listViews: async () => {
          const res = await snapQuery<{ name: string; sql: string }>(
            "SELECT name, COALESCE(sql, '') AS sql FROM sqlite_master WHERE type = 'view' ORDER BY name"
          );
          const rows = res.rows.map((r) => ({ name: String(r.name), sql: String(r.sql) }));
          return this.prefix ? rows.filter((v) => v.name.startsWith(this.prefix)) : rows;
        },
        checkCompatibility: (p, k) => this.checkCompatibility(p, k),
        beginTransaction: async () => { /* managed by withConsistentSnapshot */ },
        commit: async () => { /* managed by withConsistentSnapshot */ },
        rollback: async () => { /* managed by withConsistentSnapshot */ },
        withTransaction: async <R>(nested: (t: DatabaseAdapter) => Promise<R>) => nested(snapAdapter),
        withConsistentSnapshot: async <R>(nested: (s: DatabaseAdapter) => Promise<R>) => nested(snapAdapter),
        close: async () => {
          closeOnce();
        },
      };

      const result = await fn(snapAdapter);
      if (!closed) {
        snapDb.exec('COMMIT;');
      }
      return result;
    } catch (err) {
      if (!closed) {
        try { snapDb.exec('ROLLBACK;'); } catch {}
      }
      throw err;
    } finally {
      closeOnce();
    }
  }

  public async beginTransaction(): Promise<void> {
    if (this.inTransaction) return;
    this.db.exec('BEGIN IMMEDIATE;');
    this.inTransaction = true;
  }

  public async commit(): Promise<void> {
    if (!this.inTransaction) return;
    this.db.exec('COMMIT;');
    this.inTransaction = false;
  }

  public async rollback(): Promise<void> {
    if (!this.inTransaction) return;
    this.db.exec('ROLLBACK;');
    this.inTransaction = false;
  }

  public async close(): Promise<void> {
    if (this.inTransaction) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore
      }
      this.inTransaction = false;
    }
    this.db.close();
  }
}
