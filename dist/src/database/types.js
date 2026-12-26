export function validateTablePrefix(prefix) {
    const clean = prefix.trim();
    if (clean.length === 0)
        return '';
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,15}$/.test(clean)) {
        throw new Error('Table prefix must start with a letter and contain only letters, digits, or underscores (max 16 chars).');
    }
    return clean;
}
export function validateSafeIdentifier(ident) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(ident)) {
        throw new Error(`Unsafe SQL identifier: ${ident}`);
    }
    return ident;
}
