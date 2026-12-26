import { MariaDbAdapter } from './mariadb-adapter.js';
import { SqliteAdapter } from './sqlite-adapter.js';
export function createDatabaseAdapter(config, paths) {
    if (config.driver === 'mariadb') {
        return new MariaDbAdapter(config);
    }
    return new SqliteAdapter({
        ...config,
        sqlitePath: config.sqlitePath || paths.sqliteDbFile,
    });
}
export class DatabaseManager {
    adapter = null;
    paths;
    constructor(paths) {
        this.paths = paths;
    }
    connect(config) {
        this.adapter = createDatabaseAdapter(config, this.paths);
        return this.adapter;
    }
    get() {
        if (!this.adapter) {
            throw new Error('Database connection is not initialized.');
        }
        return this.adapter;
    }
    isConnected() {
        return this.adapter !== null;
    }
    async close() {
        if (this.adapter) {
            await this.adapter.close();
            this.adapter = null;
        }
    }
}
