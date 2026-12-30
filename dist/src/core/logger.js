import fs from 'node:fs';
import path from 'node:path';
const LEVEL_RANK = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40,
};
const SENSITIVE_KEY_PATTERN = /(password|passwd|secret|token|cookie|authorization|session|privatekey|private_key|signature|db_pass|dbpass)/i;
export function redactSecrets(value, depth = 0) {
    if (depth > 6 || value === null || value === undefined)
        return value;
    if (typeof value === 'string') {
        if (value.includes('BEGIN PRIVATE KEY') || value.includes('BEGIN EC PRIVATE KEY')) {
            return '[REDACTED_PRIVATE_KEY]';
        }
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => redactSecrets(item, depth + 1));
    }
    if (typeof value === 'object') {
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            if (SENSITIVE_KEY_PATTERN.test(key)) {
                out[key] = '[REDACTED]';
            }
            else {
                out[key] = redactSecrets(val, depth + 1);
            }
        }
        return out;
    }
    return value;
}
export class CmsLogger {
    minLevel;
    logFilePath;
    consoleOutput;
    writeQueue = [];
    inFlightBatch = [];
    flushing = false;
    maxQueuedLines = 500;
    constructor(logsDir, level = 'info', consoleOutput = true) {
        this.minLevel = level;
        this.logFilePath = path.join(logsDir, 'cms.log');
        this.consoleOutput = consoleOutput;
        try {
            fs.mkdirSync(logsDir, { recursive: true, mode: 0o750 });
        }
        catch {
            // Ignore if test dir is virtual
        }
    }
    setLevel(level) {
        this.minLevel = level;
    }
    getLevel() {
        return this.minLevel;
    }
    getLogFilePath() {
        return this.logFilePath;
    }
    drainAsync() {
        if (this.flushing || this.writeQueue.length === 0)
            return;
        this.flushing = true;
        const items = this.writeQueue.splice(0, this.writeQueue.length);
        this.inFlightBatch = items;
        const batch = items.join('');
        fs.promises
            .appendFile(this.logFilePath, batch, { mode: 0o600 })
            .catch(() => {
            // Never crash request handlers on logging failure
        })
            .finally(() => {
            this.inFlightBatch = [];
            this.flushing = false;
            if (this.writeQueue.length > 0) {
                this.drainAsync();
            }
        });
    }
    async flush() {
        if (this.writeQueue.length === 0)
            return;
        const batch = this.writeQueue.splice(0, this.writeQueue.length).join('');
        try {
            await fs.promises.appendFile(this.logFilePath, batch, { mode: 0o600 });
        }
        catch {
            // Non-fatal
        }
    }
    write(level, scope, message, meta) {
        if (LEVEL_RANK[level] < LEVEL_RANK[this.minLevel])
            return;
        const entry = {
            ts: new Date().toISOString(),
            level,
            scope,
            message,
            ...(meta ? { meta: redactSecrets(meta) } : {}),
        };
        const line = JSON.stringify(entry);
        if (this.consoleOutput) {
            if (level === 'error')
                console.error(line);
            else if (level === 'warn')
                console.warn(line);
            else
                console.log(line);
        }
        // Bounded async buffering for normal logs; immediate durable write for errors (ARCH-01)
        if (level === 'error') {
            try {
                fs.appendFileSync(this.logFilePath, line + '\n', { mode: 0o600 });
            }
            catch {
                // Never crash request handlers on logging failure
            }
            return;
        }
        if (this.writeQueue.length >= this.maxQueuedLines) {
            this.writeQueue.shift();
        }
        this.writeQueue.push(line + '\n');
        this.drainAsync();
    }
    debug(scope, message, meta) {
        this.write('debug', scope, message, meta);
    }
    info(scope, message, meta) {
        this.write('info', scope, message, meta);
    }
    warn(scope, message, meta) {
        this.write('warn', scope, message, meta);
    }
    error(scope, message, meta) {
        this.write('error', scope, message, meta);
    }
    parseTailLines(content, limit, fromPartialStart) {
        const rawLines = content.split('\n');
        if (fromPartialStart && rawLines.length > 0) {
            rawLines.shift();
        }
        const lines = rawLines.map((l) => l.trim()).filter(Boolean);
        const slice = lines.slice(-Math.min(Math.max(1, limit), 500)).reverse();
        return slice.map((line) => {
            try {
                return JSON.parse(line);
            }
            catch {
                return { ts: '', level: 'info', scope: 'raw', message: line };
            }
        });
    }
    mergePendingEntries(diskEntries, limit) {
        const safeLimit = Math.min(Math.max(1, limit), 500);
        const allPending = [...this.inFlightBatch, ...this.writeQueue];
        if (allPending.length === 0)
            return diskEntries.slice(0, safeLimit);
        const pending = [];
        for (let i = allPending.length - 1; i >= 0; i--) {
            const line = allPending[i].trim();
            if (!line)
                continue;
            try {
                pending.push(JSON.parse(line));
            }
            catch {
                pending.push({ ts: '', level: 'info', scope: 'raw', message: line });
            }
        }
        return [...pending, ...diskEntries].slice(0, safeLimit);
    }
    readRecent(limit = 100) {
        const maxBytes = 256 * 1024;
        let fd = null;
        try {
            fd = fs.openSync(this.logFilePath, 'r');
            const stat = fs.fstatSync(fd);
            if (stat.size <= 0)
                return this.mergePendingEntries([], limit);
            const readSize = Math.min(stat.size, maxBytes);
            const offset = Math.max(0, stat.size - readSize);
            const buf = Buffer.allocUnsafe(readSize);
            const bytesRead = fs.readSync(fd, buf, 0, readSize, offset);
            return this.mergePendingEntries(this.parseTailLines(buf.subarray(0, bytesRead).toString('utf8'), limit, offset > 0), limit);
        }
        catch {
            return this.mergePendingEntries([], limit);
        }
        finally {
            if (fd !== null) {
                try {
                    fs.closeSync(fd);
                }
                catch { }
            }
        }
    }
    async readRecentAsync(limit = 100) {
        const maxBytes = 256 * 1024;
        let handle = null;
        try {
            handle = await fs.promises.open(this.logFilePath, 'r');
            const stat = await handle.stat();
            if (stat.size <= 0)
                return this.mergePendingEntries([], limit);
            const readSize = Math.min(stat.size, maxBytes);
            const offset = Math.max(0, stat.size - readSize);
            const buf = Buffer.allocUnsafe(readSize);
            const { bytesRead } = await handle.read(buf, 0, readSize, offset);
            return this.mergePendingEntries(this.parseTailLines(buf.subarray(0, bytesRead).toString('utf8'), limit, offset > 0), limit);
        }
        catch {
            return this.mergePendingEntries([], limit);
        }
        finally {
            if (handle !== null) {
                try {
                    await handle.close();
                }
                catch { }
            }
        }
    }
}
