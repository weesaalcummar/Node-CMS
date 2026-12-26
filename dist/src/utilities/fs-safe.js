import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
/**
 * Ensures a resolved path stays strictly inside baseDir using a trailing path.sep boundary check.
 * Throws if traversal or escape is detected.
 */
export function resolveConfinedPath(baseDir, relativePath) {
    const normalizedBase = path.resolve(baseDir);
    if (relativePath.includes('\0')) {
        throw new Error('Path contains null byte');
    }
    if (path.isAbsolute(relativePath)) {
        throw new Error('Absolute paths are not allowed');
    }
    const resolved = path.resolve(normalizedBase, relativePath);
    if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
        throw new Error(`Path escapes allowed directory: ${relativePath}`);
    }
    return resolved;
}
export function atomicWriteFile(filePath, data, mode = 0o600) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, data, { mode });
    fs.renameSync(tmpPath, filePath);
}
export function atomicWriteJson(filePath, value, mode = 0o600) {
    atomicWriteFile(filePath, JSON.stringify(value, null, 2) + '\n', mode);
}
export function readJsonIfExists(filePath) {
    if (!fs.existsSync(filePath))
        return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
}
export function isDirectoryWritable(dirPath) {
    try {
        fs.mkdirSync(dirPath, { recursive: true, mode: 0o750 });
        const probe = path.join(dirPath, `.write-probe-${crypto.randomBytes(6).toString('hex')}`);
        fs.writeFileSync(probe, 'ok', { mode: 0o600 });
        fs.unlinkSync(probe);
        return true;
    }
    catch {
        return false;
    }
}
export function getAvailableDiskBytes(targetDir) {
    try {
        fs.mkdirSync(targetDir, { recursive: true });
        const stats = fs.statfsSync(targetDir);
        return Number(stats.bavail) * Number(stats.bsize);
    }
    catch {
        return -1;
    }
}
export function getDirectorySizeBytes(dirPath) {
    if (!fs.existsSync(dirPath))
        return 0;
    let total = 0;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
        const full = path.join(dirPath, entry.name);
        try {
            if (entry.isSymbolicLink())
                continue;
            if (entry.isDirectory()) {
                total += getDirectorySizeBytes(full);
            }
            else if (entry.isFile()) {
                total += fs.statSync(full).size;
            }
        }
        catch {
            // Ignore vanished temp files
        }
    }
    return total;
}
export function removeDirectorySafe(dirPath, allowedBase) {
    const base = path.resolve(allowedBase);
    const target = path.resolve(dirPath);
    if (!target.startsWith(base + path.sep)) {
        throw new Error('Refusing to remove directory outside allowed base');
    }
    if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
    }
}
