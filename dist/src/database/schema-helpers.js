import fs from 'node:fs';
import path from 'node:path';
import { ConflictError } from '../core/errors.js';
export function tableExists(db, tableName, options) {
    return db.tableExists(tableName, options);
}
export function columnExists(db, tableName, columnName, options) {
    return db.columnExists(tableName, columnName, options);
}
export function indexExists(db, tableName, indexName, options) {
    return db.indexExists(tableName, indexName, options);
}
export function foreignKeyExists(db, tableName, fkName, options) {
    return db.foreignKeyExists(tableName, fkName, options);
}
export function constraintExists(db, tableName, constraintName, options) {
    return db.constraintExists(tableName, constraintName, options);
}
export function parseDbServerVersion(rawVersion) {
    const isMaria = /mariadb/i.test(rawVersion);
    const engine = isMaria ? 'MariaDB' : 'MySQL';
    const match = rawVersion.match(/(\d+)\.(\d+)\.(\d+)/);
    const major = match ? Number(match[1]) : 0;
    const minor = match ? Number(match[2]) : 0;
    const patch = match ? Number(match[3]) : 0;
    if (engine === 'MariaDB') {
        const minVersionMet = major > 10 || (major === 10 && minor >= 4);
        const recommendedMet = major > 10 || (major === 10 && minor >= 6);
        return { engine, major, minor, patch, minVersionMet, recommendedMet };
    }
    const minVersionMet = major >= 8 || (major === 5 && minor >= 7);
    const recommendedMet = major >= 8;
    return { engine, major, minor, patch, minVersionMet, recommendedMet };
}
function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    if (pid === process.pid)
        return true;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        const code = err?.code;
        // EPERM means process exists under another UID; ESRCH means no such process
        return code === 'EPERM';
    }
}
/**
 * Acquires an exclusive lock file safely and automatically recovers stale locks
 * left behind by crashed processes or expired operations.
 */
export function acquireExclusiveLock(lockFile, payload, conflictMessage, staleMs = 10 * 60 * 1000) {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o750 });
    const tryCreate = () => {
        try {
            const fd = fs.openSync(lockFile, 'wx', 0o600);
            try {
                fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), ...payload }));
            }
            finally {
                fs.closeSync(fd);
            }
            return true;
        }
        catch (err) {
            if (err?.code === 'EEXIST') {
                return false;
            }
            throw err;
        }
    };
    if (tryCreate())
        return;
    // Inspect existing lock to determine if it is stale (dead PID or expired TTL)
    let isStale = false;
    try {
        const stat = fs.statSync(lockFile);
        const ageMs = Date.now() - stat.mtimeMs;
        const raw = fs.readFileSync(lockFile, 'utf8').trim();
        if (!raw) {
            isStale = ageMs > 30_000;
        }
        else {
            const parsed = JSON.parse(raw);
            const pid = typeof parsed.pid === 'number' ? parsed.pid : Number(parsed.pid);
            const startedStr = String(parsed.startedAt || parsed.at || '');
            const startedMs = startedStr ? Date.parse(startedStr) : NaN;
            const effectiveAgeMs = Number.isFinite(startedMs) ? Date.now() - startedMs : ageMs;
            if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !isPidAlive(pid)) {
                isStale = true;
            }
            else if (effectiveAgeMs > staleMs) {
                isStale = true;
            }
        }
    }
    catch {
        // Unparseable lock file older than 30s can be safely reclaimed
        try {
            const stat = fs.statSync(lockFile);
            if (Date.now() - stat.mtimeMs > 30_000)
                isStale = true;
        }
        catch {
            isStale = true;
        }
    }
    if (isStale) {
        try {
            fs.unlinkSync(lockFile);
        }
        catch {
            // Ignore unlink race
        }
        if (tryCreate())
            return;
    }
    throw new ConflictError(conflictMessage);
}
export function releaseExclusiveLock(lockFile) {
    try {
        if (fs.existsSync(lockFile)) {
            fs.unlinkSync(lockFile);
        }
    }
    catch {
        // Non-fatal cleanup
    }
}
