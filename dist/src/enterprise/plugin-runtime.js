import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { resolveActiveTenant } from './enterprise-context.js';
import { PluginManifestSchema, } from './plugin-package-service.js';
import { resolveConfinedPath } from '../utilities/fs-safe.js';
const loadedPluginsRegistry = new Map();
const registeredRouteKeys = new Set();
export function getLoadedCompiledPlugins() {
    return Array.from(loadedPluginsRegistry.values());
}
export function getLoadedCompiledPluginMenus() {
    const out = [];
    for (const p of loadedPluginsRegistry.values()) {
        if (p.status === 'active') {
            out.push(...p.menus);
        }
    }
    return out;
}
function escapeHtml(raw) {
    return raw
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}
/**
 * Loads all active, Ed25519-verified compiled plugins stored under <sharedRoot>/plugins/installed/.
 *
 * SECURITY MODEL NOTE:
 * In-process JavaScript execution is NOT a security sandbox.
 * Therefore, this loader re-verifies the Ed25519 publisher signature and entry point SHA-256
 * against `trusted_plugin_publishers` on EVERY startup before importing plugin code.
 * Faulty plugins are quarantined (status='failed') so they never prevent CMS startup.
 */
export async function loadActiveCompiledPlugins(app, ctx, pkgService) {
    loadedPluginsRegistry.clear();
    registeredRouteKeys.clear();
    if (process.env.BH_SAFE_MODE === 'true') {
        ctx.logger.warn('plugins', 'BH_SAFE_MODE=true — skipping compiled plugin runtime loading.');
        return [];
    }
    if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
        return [];
    }
    const storage = pkgService.getStoragePaths();
    if (!fs.existsSync(storage.installedDir)) {
        return [];
    }
    const db = ctx.dbManager.get();
    const hasTrustTable = await db.tableExists('trusted_plugin_publishers').catch(() => false);
    if (!hasTrustTable) {
        return [];
    }
    const results = [];
    for (const dirEntry of fs.readdirSync(storage.installedDir, { withFileTypes: true })) {
        if (!dirEntry.isDirectory())
            continue;
        const pluginId = dirEntry.name;
        const ptr = pkgService.getPluginPointer(pluginId);
        if (!ptr || ptr.status !== 'active')
            continue;
        const loaded = await loadSingleCompiledPlugin(app, ctx, pkgService, ptr);
        loadedPluginsRegistry.set(pluginId, loaded);
        results.push(loaded);
    }
    return results;
}
async function loadSingleCompiledPlugin(app, ctx, pkgService, ptr) {
    const storage = pkgService.getStoragePaths();
    const pluginRoot = resolveConfinedPath(storage.installedDir, ptr.pluginId);
    const releaseDir = resolveConfinedPath(path.join(pluginRoot, 'releases'), ptr.activeVersion);
    const fail = async (reason, name = ptr.pluginId) => {
        ctx.logger.error('plugins', `Quarantined plugin ${ptr.pluginId}@${ptr.activeVersion}: ${reason}`);
        await pkgService.setPluginStatus(ptr.pluginId, 'failed', 'system-runtime').catch(() => { });
        return {
            pluginId: ptr.pluginId,
            name,
            version: ptr.activeVersion,
            publisherId: ptr.publisherId,
            keyId: ptr.keyId,
            status: 'failed',
            error: reason,
            loadedAt: new Date().toISOString(),
            menus: [],
        };
    };
    try {
        const manifestPath = path.join(releaseDir, 'plugin.json');
        const checksumsPath = path.join(releaseDir, 'checksums.json');
        const signaturePath = path.join(releaseDir, 'signature.json');
        if (!fs.existsSync(manifestPath) || !fs.existsSync(checksumsPath) || !fs.existsSync(signaturePath)) {
            return await fail('Missing plugin.json, checksums.json, or signature.json');
        }
        const manifest = PluginManifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
        const sigEnv = JSON.parse(fs.readFileSync(signaturePath, 'utf8'));
        // Re-verify publisher key is STILL active (revoked keys block startup execution immediately!)
        const db = ctx.dbManager.get();
        const pubRes = await db.query(`SELECT public_key_pem FROM ${db.table('trusted_plugin_publishers')}
        WHERE key_id = ? AND publisher_id = ? AND status = 'active' LIMIT 1`, [sigEnv.keyId, sigEnv.publisherId]);
        const publisher = pubRes.rows[0];
        if (!publisher) {
            return await fail(`Publisher key ${sigEnv.publisherId}/${sigEnv.keyId} is missing or revoked`, manifest.name);
        }
        const checksumsBuf = fs.readFileSync(checksumsPath);
        const sigOk = crypto.verify(null, checksumsBuf, publisher.public_key_pem, Buffer.from(sigEnv.signatureBase64, 'base64'));
        if (!sigOk) {
            return await fail('Ed25519 signature verification failed at runtime load', manifest.name);
        }
        const checksumMap = JSON.parse(checksumsBuf.toString('utf8'));
        const entryPath = resolveConfinedPath(releaseDir, manifest.entryPoint);
        if (!fs.existsSync(entryPath)) {
            return await fail(`Entry point ${manifest.entryPoint} missing`, manifest.name);
        }
        const expectedEntryHash = checksumMap[manifest.entryPoint];
        if (!expectedEntryHash || sha256File(entryPath) !== expectedEntryHash) {
            return await fail(`Entry point ${manifest.entryPoint} failed SHA-256 integrity verification`, manifest.name);
        }
        // Allowed route prefixes strictly prevent colliding with or overriding CMS core routes
        const allowedAppPrefix = `/app/${manifest.pluginId}`;
        const allowedApiPrefix = `/api/v1/plugins/${manifest.pluginId}`;
        const menus = [];
        const safeTablePrefix = manifest.pluginId.replace(/[^a-z0-9]/g, '_').slice(0, 20);
        const sdk = {
            sdkVersion: '1.0',
            pluginId: manifest.pluginId,
            version: manifest.version,
            db: () => ctx.dbManager.get(),
            logger: ctx.logger,
            audit: ctx.audit,
            table: (shortName) => {
                const clean = shortName.replace(/[^a-z0-9_]/gi, '').toLowerCase().slice(0, 28);
                return ctx.dbManager.get().table(`plg_${safeTablePrefix}_${clean}`);
            },
            requireAuth: (req, reply) => requireAuth(req, reply, ctx),
            requireCsrf: (req, token) => requireValidCsrf(req, token),
            resolveTenant: (req) => resolveActiveTenant(req, ctx),
            registerRoute: (method, routePath, handler) => {
                const normalized = routePath.startsWith('/') ? routePath : `/${routePath}`;
                const inAllowedScope = normalized === allowedAppPrefix ||
                    normalized.startsWith(`${allowedAppPrefix}/`) ||
                    normalized === allowedApiPrefix ||
                    normalized.startsWith(`${allowedApiPrefix}/`);
                if (!inAllowedScope) {
                    throw new Error(`Plugin ${manifest.pluginId} attempted to register disallowed route "${normalized}". Allowed prefixes: ${allowedAppPrefix}, ${allowedApiPrefix}.`);
                }
                const routeKey = `${method}:${normalized}`;
                if (registeredRouteKeys.has(routeKey)) {
                    throw new Error(`Duplicate plugin route registration: ${routeKey}`);
                }
                registeredRouteKeys.add(routeKey);
                app.route({ method, url: normalized, handler });
            },
            registerMenu: (menu) => {
                menus.push({
                    pluginId: manifest.pluginId,
                    label: menu.label,
                    path: menu.path,
                    scope: menu.scope || 'tenant_admin',
                });
            },
            renderPage: (reply, title, bodyHtml) => {
                const safeTitle = escapeHtml(title);
                const safeVer = escapeHtml(manifest.version);
                const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle} · BasketHunt Plugin</title><style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;background:#f8fafc;color:#0f172a}.top{background:#111318;color:#fff;padding:12px 20px;display:flex;justify-content:space-between;align-items:center}.top a{color:#ff8a21;text-decoration:none;font-size:13px;font-weight:600}.badge{background:rgba(255,107,0,.18);color:#ff9b52;border:1px solid rgba(255,107,0,.4);padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600}.wrap{max-width:960px;margin:24px auto;padding:0 20px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin-bottom:16px}table{width:100%;border-collapse:collapse}th,td{padding:8px 10px;border-bottom:1px solid #e2e8f0;text-align:left;font-size:13px}input,button{font-size:13px;padding:7px 10px;border-radius:6px;border:1px solid #cbd5e1}button.pri{background:#ff6b00;color:#fff;border-color:#ff6b00;cursor:pointer}button.dng{background:#ef4444;color:#fff;border-color:#ef4444;cursor:pointer}</style></head><body><div class="top"><div><strong>${safeTitle}</strong> <span class="badge">v${safeVer}</span></div><div><a href="/super-admin/plugins">← Plugin Center</a></div></div><div class="wrap">${bodyHtml}</div></body></html>`;
                return reply.type('text/html; charset=utf-8').send(page);
            },
        };
        const modUrl = `${pathToFileURL(entryPath).href}?v=${encodeURIComponent(manifest.version)}&t=${Date.now()}`;
        const mod = (await import(modUrl));
        const registerFn = mod.register || mod.default?.register;
        if (typeof registerFn !== 'function') {
            return await fail(`Entry point ${manifest.entryPoint} must export register(sdk)`, manifest.name);
        }
        await registerFn(sdk);
        // Fallback default menu from manifest if register() didn't register custom menus
        if (menus.length === 0 && manifest.menus.length > 0) {
            for (const m of manifest.menus) {
                menus.push({ pluginId: manifest.pluginId, label: m.label, path: m.path, scope: m.scope });
            }
        }
        ctx.logger.info('plugins', `Loaded compiled plugin ${manifest.pluginId} v${manifest.version} (${menus.length} menu(s))`);
        return {
            pluginId: manifest.pluginId,
            name: manifest.name,
            version: manifest.version,
            publisherId: sigEnv.publisherId,
            keyId: sigEnv.keyId,
            status: 'active',
            loadedAt: new Date().toISOString(),
            menus,
        };
    }
    catch (err) {
        return await fail(err instanceof Error ? err.message : String(err));
    }
}
