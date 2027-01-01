import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CMS_VERSION } from './constants.js';
const MIME_BY_EXT = {
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject',
    '.json': 'application/json; charset=utf-8',
};
const MAX_ASSET_META_CACHE_ENTRIES = 256;
const fingerprintCache = new Map();
const checksumCache = new Map();
const assetMetaCache = new Map();
export function clearReleaseAssetCaches() {
    fingerprintCache.clear();
    checksumCache.clear();
    assetMetaCache.clear();
}
export function getReleaseAssetMetaCacheSize() {
    return assetMetaCache.size;
}
function collectAssetFilesSorted(assetsDir) {
    const results = [];
    if (!fs.existsSync(assetsDir))
        return results;
    function walk(dir) {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (entry.name.startsWith('.'))
                continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            }
            else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (MIME_BY_EXT[ext]) {
                    results.push(full);
                }
            }
        }
    }
    walk(assetsDir);
    results.sort((a, b) => a.localeCompare(b));
    return results;
}
function hashFilePrefix(filePath, len = 12) {
    try {
        if (fs.existsSync(filePath)) {
            return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, len);
        }
    }
    catch {
        // ignore unreadable asset
    }
    return '';
}
export function getBuildFingerprint(paths) {
    const cacheKey = `${paths.releaseDir || paths.appRoot}:${paths.publicDir}`;
    const cached = fingerprintCache.get(cacheKey);
    if (cached)
        return cached;
    const h = crypto.createHash('sha256');
    h.update(CMS_VERSION);
    const biDir = paths.releaseDir || paths.appRoot;
    const biPath = path.join(biDir, 'BUILD-INFO.json');
    if (fs.existsSync(biPath)) {
        try {
            h.update(fs.readFileSync(biPath));
        }
        catch {
            // ignore
        }
    }
    const assetsRoot = path.join(paths.publicDir, 'assets');
    for (const full of collectAssetFilesSorted(assetsRoot)) {
        const rel = path.relative(assetsRoot, full).split(path.sep).join('/');
        try {
            h.update(rel);
            h.update('\0');
            h.update(fs.readFileSync(full));
            h.update('\0');
        }
        catch {
            // ignore unreadable asset
        }
    }
    const safeVer = CMS_VERSION.replace(/[^a-zA-Z0-9.-]/g, '');
    const fp = `${safeVer}-${h.digest('hex').slice(0, 12)}`;
    fingerprintCache.set(cacheKey, fp);
    return fp;
}
export function cmsAssetUrl(pathsOrFingerprint, relPath) {
    const fp = typeof pathsOrFingerprint === 'string' ? pathsOrFingerprint : getBuildFingerprint(pathsOrFingerprint);
    const cleanRel = String(relPath || '').replace(/^\/+/, '').replace(/^assets\//, '');
    return `/cms-assets/${encodeURIComponent(fp)}/${cleanRel}`;
}
export function getReleaseAssetChecksums(paths) {
    const cached = checksumCache.get(paths.publicDir);
    if (cached)
        return cached;
    const tracked = [
        'css/baskethunt.css',
        'js/cms.js',
        'js/htmx.min.js',
        'js/alpine.min.js',
        'images/brand/web-logo-165.png',
        'images/brand/web-logo-200.png',
        'images/brand/web-logo-330.png',
        'images/brand/web-logo-400.png',
        'images/brand/site-icon-32.png',
        'images/brand/site-icon-64.png',
        'images/brand/site-icon-128.png',
        'images/brand/site-icon-180.png',
        'images/brand/site-icon-192.png',
        'images/brand/site-icon-512.png',
    ];
    const result = {};
    for (const rel of tracked) {
        const full = path.join(paths.publicDir, 'assets', rel);
        const hash = hashFilePrefix(full, 12);
        if (hash)
            result[rel] = hash;
    }
    checksumCache.set(paths.publicDir, result);
    return result;
}
export function resolveSafeReleaseAsset(paths, rawSubpath) {
    if (!rawSubpath || rawSubpath.includes('\0') || rawSubpath.includes('\\')) {
        return null;
    }
    let decoded = rawSubpath;
    try {
        decoded = decodeURIComponent(rawSubpath);
    }
    catch {
        return null;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
        return null;
    }
    const normalized = path.posix.normalize('/' + decoded).replace(/^\/+/, '');
    if (!normalized || normalized.startsWith('..') || normalized.split('/').some((seg) => seg === '..' || seg.startsWith('.'))) {
        return null;
    }
    const assetsRoot = path.resolve(paths.publicDir, 'assets');
    const cacheKey = `${assetsRoot}\0${normalized}`;
    const cached = assetMetaCache.get(cacheKey);
    if (cached) {
        return cached;
    }
    const resolved = path.resolve(assetsRoot, normalized);
    if (!resolved.startsWith(assetsRoot + path.sep)) {
        return null;
    }
    const ext = path.extname(resolved).toLowerCase();
    const mimeType = MIME_BY_EXT[ext];
    if (!mimeType) {
        return null;
    }
    try {
        const stat = fs.lstatSync(resolved);
        if (!stat.isFile() || stat.isSymbolicLink())
            return null;
        const realRoot = fs.realpathSync(assetsRoot);
        const realFile = fs.realpathSync(resolved);
        if (!realFile.startsWith(realRoot + path.sep))
            return null;
        const etag = `"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
        const meta = { filePath: realFile, mimeType, etag, size: stat.size };
        if (assetMetaCache.size >= MAX_ASSET_META_CACHE_ENTRIES) {
            const oldestKey = assetMetaCache.keys().next().value;
            if (oldestKey !== undefined)
                assetMetaCache.delete(oldestKey);
        }
        assetMetaCache.set(cacheKey, meta);
        return meta;
    }
    catch {
        return null;
    }
}
