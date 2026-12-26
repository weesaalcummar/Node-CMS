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
        try {
            fs.appendFileSync(this.logFilePath, line + '\n', { mode: 0o600 });
        }
        catch {
            // Never crash request handlers on logging failure
        }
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
    readRecent(limit = 100) {
        if (!fs.existsSync(this.logFilePath))
            return [];
        try {
            const content = fs.readFileSync(this.logFilePath, 'utf8');
            const lines = content.trim().split('\n').filter(Boolean);
            const slice = lines.slice(-Math.min(limit, 500)).reverse();
            return slice
                .map((line) => {
                try {
                    return JSON.parse(line);
                }
                catch {
                    return { ts: '', level: 'info', scope: 'raw', message: line };
                }
            });
        }
        catch {
            return [];
        }
    }
}
