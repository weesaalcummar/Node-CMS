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
  version: string;
  serverInfo: string;
  utf8mb4Supported: boolean;
  innoDbSupported: boolean;
  existingTables: string[];
  hasConflicts: boolean;
  canCreateTable: boolean;
  canInsert: boolean;
  canDropTable: boolean;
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
  getTableColumns(tableName: string): Promise<string[]>;
  exportSchemaDdl(tableName: string): Promise<string>;
  checkCompatibility(requiredPrefix: string, knownCmsTables: string[]): Promise<DbCompatibilityInfo>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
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
