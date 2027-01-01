import { computeMigrationChecksum } from '../src/database/migrations.js';
const OWNERSHIP_KEY = 'migration_0013_created_indexes';
const INDEX_TABLE = 'audit_logs';
const INDEX_NAME = 'idx_audit_event_created';
const INDEX_COLUMNS = ['event_type', 'created_at'];
/**
 * Migration 0013 (Phase 2 — DB-AUDIT-01):
 * Adds composite index (event_type, created_at) on `audit_logs` to eliminate
 * temporary B-tree sorting on filtered audit log queries:
 *   WHERE event_type = ? ORDER BY created_at DESC LIMIT ?
 *
 * Tracks exact creation ownership in `settings` so down() never drops a
 * pre-existing index on SQLite, MariaDB, or MySQL.
 */
export const auditEventCreatedIndexMigration = {
    id: '0013_audit_event_created_index',
    description: 'Add composite index (event_type, created_at) on audit_logs to eliminate temp B-tree sort',
    checksum: computeMigrationChecksum('baskethunt-cms-0013-audit-event-created-index-v1.1.12'),
    reversible: true,
    async up(db) {
        let created = false;
        if ((await db.tableExists(INDEX_TABLE)) && !(await db.indexExists(INDEX_TABLE, INDEX_NAME))) {
            const tbl = db.table(INDEX_TABLE);
            if (db.driver === 'mariadb') {
                const cols = INDEX_COLUMNS.map((c) => `\`${c}\``).join(', ');
                await db.executeDdl(`CREATE INDEX \`${INDEX_NAME}\` ON \`${tbl}\` (${cols})`);
            }
            else {
                const cols = INDEX_COLUMNS.map((c) => `"${c}"`).join(', ');
                await db.executeDdl(`CREATE INDEX IF NOT EXISTS "${INDEX_NAME}" ON "${tbl}" (${cols})`);
            }
            created = true;
        }
        if (await db.tableExists('settings')) {
            const st = db.table('settings');
            const now = new Date().toISOString();
            const payload = JSON.stringify(created ? [{ table: INDEX_TABLE, name: INDEX_NAME }] : []);
            const existing = await db.query(`SELECT setting_key FROM ${st} WHERE setting_key = ? LIMIT 1`, [OWNERSHIP_KEY]);
            if (existing.rows.length > 0) {
                await db.query(`UPDATE ${st} SET setting_value = ?, setting_group = 'migrations', updated_at = ? WHERE setting_key = ?`, [payload, now, OWNERSHIP_KEY]);
            }
            else {
                await db.query(`INSERT INTO ${st} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, 'migrations', ?)`, [OWNERSHIP_KEY, payload, now]);
            }
        }
    },
    async down(db) {
        let owned = [];
        if (await db.tableExists('settings')) {
            const st = db.table('settings');
            const res = await db.query(`SELECT setting_value FROM ${st} WHERE setting_key = ? LIMIT 1`, [OWNERSHIP_KEY]);
            if (res.rows[0]?.setting_value) {
                try {
                    const parsed = JSON.parse(res.rows[0].setting_value);
                    if (Array.isArray(parsed)) {
                        owned = parsed.filter((x) => Boolean(x) &&
                            typeof x.table === 'string' &&
                            typeof x.name === 'string');
                    }
                }
                catch {
                    owned = [];
                }
            }
        }
        for (const idx of owned) {
            if (!(await db.tableExists(idx.table)))
                continue;
            if (!(await db.indexExists(idx.table, idx.name)))
                continue;
            const tbl = db.table(idx.table);
            if (db.driver === 'mariadb') {
                await db.executeDdl(`DROP INDEX \`${idx.name}\` ON \`${tbl}\``);
            }
            else {
                await db.executeDdl(`DROP INDEX IF EXISTS "${idx.name}"`);
            }
        }
        if (await db.tableExists('settings')) {
            await db.query(`DELETE FROM ${db.table('settings')} WHERE setting_key = ?`, [OWNERSHIP_KEY]);
        }
    },
};
