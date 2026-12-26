/**
 * Safe SQL statement parser respecting string literals, backticks, double quotes,
 * line comments (--, #), block comments (/* ... *\/), and custom statement delimiters.
 * Avoids naive `.split(';')` bugs in migrations.
 */
export function parseSqlStatements(sql, delimiter = ';') {
    const statements = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;
    let inLineComment = false;
    let inBlockComment = false;
    const delim = delimiter || ';';
    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i] ?? '';
        const next = sql[i + 1] ?? '';
        if (inLineComment) {
            if (ch === '\n') {
                inLineComment = false;
                current += ch;
            }
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                i++;
            }
            continue;
        }
        if (!inSingle && !inDouble && !inBacktick) {
            if ((ch === '-' && next === '-') || ch === '#') {
                inLineComment = true;
                continue;
            }
            if (ch === '/' && next === '*') {
                inBlockComment = true;
                i++;
                continue;
            }
            if (sql.slice(i, i + delim.length) === delim) {
                const trimmed = current.trim();
                if (trimmed.length > 0) {
                    statements.push(trimmed);
                }
                current = '';
                i += delim.length - 1;
                continue;
            }
        }
        if (ch === "'" && !inDouble && !inBacktick) {
            if (inSingle && next === "'") {
                current += "''";
                i++;
                continue;
            }
            if (inSingle && sql[i - 1] === '\\') {
                current += ch;
                continue;
            }
            inSingle = !inSingle;
        }
        else if (ch === '"' && !inSingle && !inBacktick) {
            if (inDouble && sql[i - 1] === '\\') {
                current += ch;
                continue;
            }
            inDouble = !inDouble;
        }
        else if (ch === '`' && !inSingle && !inDouble) {
            inBacktick = !inBacktick;
        }
        current += ch;
    }
    const tail = current.trim();
    if (tail.length > 0) {
        statements.push(tail);
    }
    return statements;
}
