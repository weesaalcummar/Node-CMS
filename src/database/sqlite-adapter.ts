import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  type DatabaseAdapter,
  type DbCompatibilityInfo,
  type DbConfig,
  type QueryResult,
  validateSafeIdentifier,
  validateTablePrefix,
} from './types.js';

type SqliteStatement = {
  all: (...params: unknown[]) => Record<string, unknown>[];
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
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore if not currently in WAL mode
    }
    db.exec('PRAGMA journal_mode = DELETE;');
    db.exec('PRAGMA synchronous = FULL;');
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

  public async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> {
    const stmt = this.db.prepare(sql);
    const normParams = params.map(normalizeParam);
    const trimmed = sql.trim().toUpperCase();
    if (
      trimmed.startsWith('SELECT') ||
      trimmed.startsWith('PRAGMA') ||
      trimmed.startsWith('WITH') ||
      trimmed.startsWith('EXPLAIN')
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

  public async getTableColumns(tableName: string): Promise<string[]> {
    const safe = validateSafeIdentifier(tableName);
    const res = await this.query<{ name: string }>(`PRAGMA table_info("${safe}")`);
    return res.rows.map((r) => String(r.name));
  }

  public async exportSchemaDdl(tableName: string): Promise<string> {
    const safe = validateSafeIdentifier(tableName);
    const res = await this.query<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name = ?",
      [safe]
    );
    return String(res.rows[0]?.sql || '');
  }

  public async checkCompatibility(
    requiredPrefix: string,
    knownCmsTables: string[]
  ): Promise<DbCompatibilityInfo> {
    const existingTables = await this.listTables();
    const expected = new Set(knownCmsTables.map((t) => `${requiredPrefix}${t}`));
    const hasConflicts = existingTables.some((t) => expected.has(t));

    const probeName = validateSafeIdentifier(`_bh_probe_${Date.now().toString(36)}`);
    let canCreateTable = false;
    let canInsert = false;
    let canDropTable = false;
    try {
      await this.executeDdl(`CREATE TABLE "${probeName}" (id INTEGER PRIMARY KEY, val TEXT)`);
      canCreateTable = true;
      await this.query(`INSERT INTO "${probeName}" (id, val) VALUES (?, ?)`, [1, 'ok']);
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
      version: this.version,
      serverInfo: `Embedded SQLite ${this.version} (${this.filePath === ':memory:' ? 'in-memory' : path.basename(this.filePath)})`,
      utf8mb4Supported: true,
      innoDbSupported: true,
      existingTables,
      hasConflicts,
      canCreateTable,
      canInsert,
      canDropTable,
    };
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
