/**
 * Lossless JSON-safe encoding/decoding for streaming NDJSON database backups.
 * Preserves Buffer/Uint8Array, BigInt, Date, NULL, Unicode, decimals, and JSON strings.
 */
export function encodeDbValue(val) {
    if (val === null || val === undefined)
        return null;
    if (typeof val === 'bigint')
        return { __bhType: 'bigint', v: val.toString() };
    if (val instanceof Date)
        return { __bhType: 'date', v: val.toISOString() };
    if (Buffer.isBuffer(val))
        return { __bhType: 'bytes', v: val.toString('base64') };
    if (val instanceof Uint8Array)
        return { __bhType: 'bytes', v: Buffer.from(val).toString('base64') };
    return val;
}
export function decodeDbValue(val) {
    if (val === null || val === undefined)
        return null;
    if (typeof val === 'object' && !Array.isArray(val)) {
        const obj = val;
        if (obj.__bhType === 'bigint' && typeof obj.v === 'string')
            return BigInt(obj.v);
        if (obj.__bhType === 'date' && typeof obj.v === 'string')
            return obj.v;
        if (obj.__bhType === 'bytes' && typeof obj.v === 'string')
            return Buffer.from(obj.v, 'base64');
        if (obj.type === 'Buffer' && Array.isArray(obj.data))
            return Buffer.from(obj.data);
        // Node.js sqlite Uint8Array JSON serialization fallback ({"0":0,"1":1,...})
        if (Object.keys(obj).length > 0 && Object.keys(obj).every((k) => /^\d+$/.test(k))) {
            return Buffer.from(Object.values(obj));
        }
    }
    return val;
}
/**
 * Splits multi-statement SQL DDL safely across quotes and comments.
 */
export function splitSqlStatements(ddl) {
    const statements = [];
    let current = '';
    let quote = null;
    let inLineComment = false;
    let inBlockComment = false;
    for (let i = 0; i < ddl.length; i++) {
        const ch = ddl[i];
        const next = ddl[i + 1] ?? '';
        if (inLineComment) {
            current += ch;
            if (ch === '\n')
                inLineComment = false;
            continue;
        }
        if (inBlockComment) {
            current += ch;
            if (ch === '*' && next === '/') {
                current += '/';
                i++;
                inBlockComment = false;
            }
            continue;
        }
        if (quote) {
            current += ch;
            if (ch === '\\' && quote !== '"') {
                if (next) {
                    current += next;
                    i++;
                }
                continue;
            }
            if (ch === quote) {
                if (next === quote) {
                    current += next;
                    i++;
                }
                else {
                    quote = null;
                }
            }
            continue;
        }
        if (ch === '-' && next === '-') {
            inLineComment = true;
            current += ch;
            continue;
        }
        if (ch === '/' && next === '*') {
            inBlockComment = true;
            current += ch;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === ';') {
            const trimmed = current.trim();
            if (trimmed)
                statements.push(trimmed);
            current = '';
            continue;
        }
        current += ch;
    }
    const tail = current.trim();
    if (tail)
        statements.push(tail);
    return statements;
}
