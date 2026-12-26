import mysql from 'mysql2/promise';
import {
  type DatabaseAdapter,
  type DbCompatibilityInfo,
  type DbConfig,
  type QueryResult,
  validateSafeIdentifier,
  validateTablePrefix,
} from './types.js';

export class MariaDbAdapter implements DatabaseAdapter {
  public readonly driver = 'mariadb' as const;
  public readonly prefix: string;
  private readonly pool: mysql.Pool;
  private readonly config: DbConfig;
  private txConnection: mysql.PoolConnection | null = null;

  constructor(config: DbConfig) {
    this.config = config;
    this.prefix = validateTablePrefix(config.prefix || 'bh_');

    const ssl = config.tls
      ? { rejectUnauthorized: config.tlsRejectUnauthorized !== false }
      : undefined;

    this.pool = mysql.createPool({
      host: config.host || '127.0.0.1',
      port: config.port || 3306,
      database: config.database,
      user: config.user,
      password: config.password,
      charset: 'utf8mb4',
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 50,
      connectTimeout: 8000,
      multipleStatements: false,
      timezone: 'Z',
      ...(ssl ? { ssl } : {}),
    });
  }

  public table(name: string): string {
    return validateSafeIdentifier(`${this.prefix}${name}`);
  }

  public async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> {
    const executor = this.txConnection ?? this.pool;
    const [result] = await executor.execute(sql, params as never[]);
    if (Array.isArray(result)) {
      return {
        rows: result as T[],
        affectedRows: 0,
        insertId: null,
      };
    }
    const header = result as mysql.ResultSetHeader;
    return {
      rows: [],
      affectedRows: header.affectedRows ?? 0,
      insertId: header.insertId ?? null,
    };
  }

  public async executeDdl(sql: string): Promise<void> {
    const executor = this.txConnection ?? this.pool;
    await executor.query(sql);
  }

  public async ping(): Promise<{ ok: boolean; latencyMs: number; version: string }> {
    const start = Date.now();
    const res = await this.query<{ ver: string }>('SELECT VERSION() AS ver');
    return {
      ok: true,
      latencyMs: Date.now() - start,
      version: String(res.rows[0]?.ver || 'unknown'),
    };
  }

  public async listTables(): Promise<string[]> {
    const res = await this.query<Record<string, unknown>>(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME'
    );
    return res.rows.map((r) => String(r.name));
  }

  public async dumpTableRows(tableName: string): Promise<Record<string, unknown>[]> {
    const safe = validateSafeIdentifier(tableName);
    const res = await this.query<Record<string, unknown>>(`SELECT * FROM \`${safe}\``);
    return res.rows;
  }

  public async getTableColumns(tableName: string): Promise<string[]> {
    const safe = validateSafeIdentifier(tableName);
    const res = await this.query<{ col: string }>(
      'SELECT COLUMN_NAME AS col FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [safe]
    );
    return res.rows.map((r) => String(r.col));
  }

  public async exportSchemaDdl(tableName: string): Promise<string> {
    const safe = validateSafeIdentifier(tableName);
    const [rows] = await this.pool.query<mysql.RowDataPacket[]>(`SHOW CREATE TABLE \`${safe}\``);
    const row = rows[0] as Record<string, unknown> | undefined;
    return String(row?.['Create Table'] || '');
  }

  public async checkCompatibility(
    requiredPrefix: string,
    knownCmsTables: string[]
  ): Promise<DbCompatibilityInfo> {
    const ping = await this.ping();
    const isMaria = /mariadb/i.test(ping.version);
    const engineRows = await this.query<{ Engine: string; Support: string }>('SHOW ENGINES');
    const inno = engineRows.rows.find((r) => r.Engine.toUpperCase() === 'INNODB');
    const innoDbSupported = Boolean(inno && ['YES', 'DEFAULT'].includes(inno.Support.toUpperCase()));

    const charsetRows = await this.query<{ Charset: string }>(
      "SHOW CHARACTER SET LIKE 'utf8mb4'"
    );
    const utf8mb4Supported = charsetRows.rows.length > 0;

    const existingTables = await this.listTables();
    const expectedPrefixed = new Set(knownCmsTables.map((t) => `${requiredPrefix}${t}`));
    const hasConflicts = existingTables.some((t) => expectedPrefixed.has(t));

    // Probe CREATE/INSERT/DROP permissions on a short-lived temp table
    const probeName = validateSafeIdentifier(`_bh_probe_${Date.now().toString(36)}`);
    let canCreateTable = false;
    let canInsert = false;
    let canDropTable = false;
    try {
      await this.executeDdl(
        `CREATE TABLE \`${probeName}\` (id INT PRIMARY KEY, val VARCHAR(16)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
      );
      canCreateTable = true;
      await this.query(`INSERT INTO \`${probeName}\` (id, val) VALUES (?, ?)`, [1, 'ok']);
      canInsert = true;
      await this.executeDdl(`DROP TABLE \`${probeName}\``);
      canDropTable = true;
    } catch {
      try {
        await this.executeDdl(`DROP TABLE IF EXISTS \`${probeName}\``);
      } catch {
        // Ignore cleanup failure
      }
    }

    return {
      driver: 'mariadb',
      version: ping.version,
      serverInfo: `${isMaria ? 'MariaDB' : 'MySQL'} ${ping.version} (${this.config.host}:${this.config.port})`,
      utf8mb4Supported,
      innoDbSupported,
      existingTables,
      hasConflicts,
      canCreateTable,
      canInsert,
      canDropTable,
    };
  }

  public async beginTransaction(): Promise<void> {
    if (this.txConnection) return;
    const conn = await this.pool.getConnection();
    await conn.beginTransaction();
    this.txConnection = conn;
  }

  public async commit(): Promise<void> {
    if (!this.txConnection) return;
    try {
      await this.txConnection.commit();
    } finally {
      this.txConnection.release();
      this.txConnection = null;
    }
  }

  public async rollback(): Promise<void> {
    if (!this.txConnection) return;
    try {
      await this.txConnection.rollback();
    } finally {
      this.txConnection.release();
      this.txConnection = null;
    }
  }

  public async close(): Promise<void> {
    if (this.txConnection) {
      this.txConnection.release();
      this.txConnection = null;
    }
    await this.pool.end();
  }
}
