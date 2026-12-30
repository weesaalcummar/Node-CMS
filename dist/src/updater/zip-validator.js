import fs from 'node:fs';
import path from 'node:path';
import yauzl from 'yauzl';
import { MAX_ARCHIVE_FILES, MAX_COMPRESSION_RATIO, MAX_EXTRACTED_SIZE_BYTES, } from '../core/constants.js';
import { resolveConfinedPath } from '../utilities/fs-safe.js';
import { UpdateError } from '../core/errors.js';
const ALLOWED_TOP_LEVEL = new Set([
    'manifest.json',
    'manifest.sig',
    'checksums.json',
    'changelog.md',
    'release',
    'migrations',
]);
const FORBIDDEN_PATH_PATTERNS = [
    /(^|\/)\.env(\.|$)/i,
    /(^|\/)private\/config(\/|$)/i,
    /(^|\/)shared\/config(\/|$)/i,
    /(^|\/)shared\/storage(\/|$)/i,
    /(^|\/)shared\/backups(\/|$)/i,
    /(^|\/)trusted-keys\/.*private/i,
    /\.pem$/i,
    /\.key$/i,
];
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
export function validateArchiveEntryName(rawName, allowedTopLevel = ALLOWED_TOP_LEVEL) {
    if (!rawName || typeof rawName !== 'string') {
        throw new UpdateError('Archive contains an empty filename entry.', 'zip-validation');
    }
    if (rawName.includes('\0') || rawName.includes('\\')) {
        throw new UpdateError(`Archive entry contains unsafe characters: "${rawName}"`, 'zip-validation');
    }
    if (rawName.startsWith('/') || WINDOWS_DRIVE_RE.test(rawName)) {
        throw new UpdateError(`Archive entry uses forbidden absolute path: "${rawName}"`, 'zip-validation');
    }
    const normalized = path.posix.normalize(rawName);
    if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) {
        throw new UpdateError(`Archive entry attempts path traversal: "${rawName}"`, 'zip-validation');
    }
    if (normalized.startsWith('./') || normalized === '.') {
        throw new UpdateError(`Archive entry uses ambiguous relative path: "${rawName}"`, 'zip-validation');
    }
    const clean = normalized.replace(/\/+$/, '');
    const parts = clean.split('/');
    const top = parts[0] || '';
    if (!allowedTopLevel.has(top)) {
        throw new UpdateError(`Unexpected top-level archive path "${top}" (not in allowlist).`, 'zip-validation');
    }
    for (const pat of FORBIDDEN_PATH_PATTERNS) {
        if (pat.test(clean)) {
            throw new UpdateError(`Archive entry targets a protected path: "${clean}"`, 'zip-validation');
        }
    }
    return clean;
}
function isSymlinkEntry(entry) {
    // Unix file mode lives in upper 16 bits of externalFileAttributes
    const mode = (entry.externalFileAttributes >>> 16) & S_IFMT;
    return mode === S_IFLNK;
}
/**
 * Safely extracts a ZIP archive to an isolated staging directory after enforcing
 * strict security checks against traversal, symlinks, zip bombs, duplicate entries,
 * excessive file counts, and forbidden protected paths.
 */
export function extractAndValidateZip(zipPath, targetDir, options) {
    return new Promise((resolve, reject) => {
        fs.mkdirSync(targetDir, { recursive: true, mode: 0o750 });
        const seen = new Set();
        const entries = [];
        let totalExtractedBytes = 0;
        let fileCount = 0;
        let failed = false;
        const fail = (err, zip) => {
            if (failed)
                return;
            failed = true;
            try {
                zip?.close();
            }
            catch {
                // Ignore close error
            }
            reject(err);
        };
        yauzl.open(zipPath, { lazyEntries: true, validateEntrySizes: true }, (openErr, zipfile) => {
            if (openErr || !zipfile) {
                fail(new UpdateError(`Invalid or corrupt ZIP archive: ${openErr?.message || 'unable to open'}`, 'zip-validation'));
                return;
            }
            zipfile.on('error', (err) => {
                fail(new UpdateError(`Corrupt ZIP stream: ${err.message}`, 'zip-validation'), zipfile);
            });
            zipfile.on('entry', (entry) => {
                if (failed)
                    return;
                try {
                    if (isSymlinkEntry(entry)) {
                        throw new UpdateError(`Archive contains forbidden symbolic link: "${entry.fileName}"`, 'zip-validation');
                    }
                    const isDir = entry.fileName.endsWith('/');
                    const cleanName = validateArchiveEntryName(entry.fileName, options?.allowedTopLevel);
                    if (seen.has(cleanName.toLowerCase())) {
                        throw new UpdateError(`Archive contains duplicate entry: "${cleanName}"`, 'zip-validation');
                    }
                    seen.add(cleanName.toLowerCase());
                    fileCount++;
                    if (fileCount > MAX_ARCHIVE_FILES) {
                        throw new UpdateError(`Archive exceeds maximum allowed entry count (${MAX_ARCHIVE_FILES}).`, 'zip-validation');
                    }
                    if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > MAX_COMPRESSION_RATIO && entry.uncompressedSize > 1024 * 1024) {
                        throw new UpdateError(`Archive entry "${cleanName}" triggers ZIP bomb ratio limit.`, 'zip-validation');
                    }
                    const destPath = resolveConfinedPath(targetDir, cleanName);
                    if (isDir) {
                        fs.mkdirSync(destPath, { recursive: true, mode: 0o750 });
                        entries.push({ fileName: cleanName, compressedSize: 0, uncompressedSize: 0, isDirectory: true });
                        zipfile.readEntry();
                        return;
                    }
                    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o750 });
                    zipfile.openReadStream(entry, (streamErr, readStream) => {
                        if (streamErr || !readStream) {
                            fail(new UpdateError(`Unable to read entry "${cleanName}": ${streamErr?.message}`, 'zip-validation'), zipfile);
                            return;
                        }
                        let entryBytes = 0;
                        const writeStream = fs.createWriteStream(destPath, { mode: 0o640 });
                        readStream.on('data', (chunk) => {
                            entryBytes += chunk.length;
                            totalExtractedBytes += chunk.length;
                            if (totalExtractedBytes > MAX_EXTRACTED_SIZE_BYTES) {
                                readStream.destroy();
                                writeStream.destroy();
                                fail(new UpdateError(`Extracted archive exceeds maximum allowed size (${Math.round(MAX_EXTRACTED_SIZE_BYTES / 1024 / 1024)} MB).`, 'zip-validation'), zipfile);
                            }
                        });
                        readStream.on('error', (err) => {
                            writeStream.destroy();
                            fail(new UpdateError(`Failed reading entry "${cleanName}": ${err.message}`, 'zip-validation'), zipfile);
                        });
                        writeStream.on('error', (err) => {
                            readStream.destroy();
                            fail(new UpdateError(`Failed extracting entry "${cleanName}": ${err.message}`, 'zip-validation'), zipfile);
                        });
                        writeStream.on('finish', () => {
                            if (failed)
                                return;
                            entries.push({
                                fileName: cleanName,
                                compressedSize: entry.compressedSize,
                                uncompressedSize: entryBytes,
                                isDirectory: false,
                            });
                            zipfile.readEntry();
                        });
                        readStream.pipe(writeStream);
                    });
                }
                catch (err) {
                    fail(err instanceof Error ? err : new Error(String(err)), zipfile);
                }
            });
            zipfile.on('end', () => {
                if (!failed) {
                    resolve(entries);
                }
            });
            zipfile.readEntry();
        });
    });
}
