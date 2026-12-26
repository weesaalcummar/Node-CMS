import type { DatabaseAdapter, DbConfig } from './types.js';
import { MariaDbAdapter } from './mariadb-adapter.js';
import { SqliteAdapter } from './sqlite-adapter.js';
import type { AppPaths } from '../core/paths.js';

export function createDatabaseAdapter(config: DbConfig, paths: AppPaths): DatabaseAdapter {
  if (config.driver === 'mariadb') {
    return new MariaDbAdapter(config);
  }
  return new SqliteAdapter({
    ...config,
    sqlitePath: config.sqlitePath || paths.sqliteDbFile,
  });
}

export class DatabaseManager {
  private adapter: DatabaseAdapter | null = null;
  private readonly paths: AppPaths;

  constructor(paths: AppPaths) {
    this.paths = paths;
  }

  public connect(config: DbConfig): DatabaseAdapter {
    this.adapter = createDatabaseAdapter(config, this.paths);
    return this.adapter;
  }

  public get(): DatabaseAdapter {
    if (!this.adapter) {
      throw new Error('Database connection is not initialized.');
    }
    return this.adapter;
  }

  public isConnected(): boolean {
    return this.adapter !== null;
  }

  public async close(): Promise<void> {
    if (this.adapter) {
      await this.adapter.close();
      this.adapter = null;
    }
  }
}
