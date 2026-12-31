export type DbDriver = 'mariadb' | 'sqlite';

export interface DbConfig {
  driver: DbDriver;
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  prefix: string;
  tls?: boolean;
  tlsRejectUnauthorized?: boolean;
  sqlitePath?: string;
}

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  affectedRows: number;
  insertId: number | string | null;
}

export interface DbCompatibilityInfo {
  driver: DbDriver;
  engine: 'MariaDB' | 'MySQL' | 'SQLite';
  version: string;
  serverInfo: string;
  minVersionMet: boolean;
  utf8mb4Supported: boolean;
  collationSupported: boolean;
  innoDbSupported: boolean;
  preparedStatementsOk: boolean;
  existingTables: string[];
  hasConflicts: boolean;
  partialInstallDetected: boolean;
  existingCompletedInstall: boolean;
  appliedMigrations: string[];
  failedMigrations: Array<{ id: string; error: string | null }>;
  canCreateTable: boolean;
  canAlterTable: boolean;
  canInsert: boolean;
  canDropTable: boolean;
  warnings: string[];
}

export interface TableLookupOptions {
  prefixed?: boolean;
}

export interface DatabaseAdapter {
  readonly driver: DbDriver;
  readonly prefix: string;
  table(name: string): string;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  executeDdl(sql: string): Promise<void>;
  ping(): Promise<{ ok: boolean; latencyMs: number; version: string }>;
  listTables(): Promise<string[]>;
  dumpTableRows(tableName: string): Promise<Record<string, unknown>[]>;
  streamTableRows?(
    tableName: string,
    batchSize: number,
    onBatch: (rows: Record<string, unknown>[]) => Promise<void> | void
  ): Promise<number>;
  getTableColumns(tableName: string): Promise<string[]>;
  tableExists(tableName: string, options?: TableLookupOptions): Promise<boolean>;
  columnExists(tableName: string, columnName: string, options?: TableLookupOptions): Promise<boolean>;
  indexExists(tableName: string, indexName: string, options?: TableLookupOptions): Promise<boolean>;
  foreignKeyExists(tableName: string, fkName: string, options?: TableLookupOptions): Promise<boolean>;
  constraintExists(tableName: string, constraintName: string, options?: TableLookupOptions): Promise<boolean>;
  exportSchemaDdl(tableName: string): Promise<string>;
  listIndexes(tableName?: string): Promise<Array<{ name: string; tableName: string; sql: string }>>;
  listViews(): Promise<Array<{ name: string; sql: string }>>;
  checkCompatibility(requiredPrefix: string, knownCmsTables: string[]): Promise<DbCompatibilityInfo>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  withTransaction<T>(fn: (tx: DatabaseAdapter) => Promise<T>): Promise<T>;
  /**
   * Executes `fn` against a dedicated, isolated point-in-time consistent read snapshot connection.
   * On MariaDB/MySQL (InnoDB), reserves a dedicated pooled connection and runs
   * `START TRANSACTION WITH CONSISTENT SNAPSHOT`, binding all reads/streams to that connection.
   * On file-backed SQLite, opens an isolated read-only connection with a read transaction.
   * Guarantees commit/rollback and connection release on success, error, or cancellation.
   */
  withConsistentSnapshot?<T>(fn: (snapDb: DatabaseAdapter) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function validateTablePrefix(prefix: string): string {
  const clean = prefix.trim();
  if (clean.length === 0) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,15}$/.test(clean)) {
    throw new Error('Table prefix must start with a letter and contain only letters, digits, or underscores (max 16 chars).');
  }
  return clean;
}

export function validateSafeIdentifier(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(ident)) {
    throw new Error(`Unsafe SQL identifier: ${ident}`);
  }
  return ident;
}
