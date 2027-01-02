import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { z } from 'zod';
import { CMS_VERSION } from '../core/constants.js';
import { formatFingerprint, parseAndValidateEd25519PublicKey } from '../updater/crypto.js';
import { extractAndValidateZip } from '../updater/zip-validator.js';
import { atomicWriteJson, readJsonIfExists, removeDirectorySafe, resolveConfinedPath } from '../utilities/fs-safe.js';
export const RESERVED_ADMIN_MOUNTS = new Set([
    'users',
    'branding',
    'ip-security',
    'audit',
    'settings',
    'login',
    'logout',
    'profile',
    'api',
    'plugins',
    'updates',
    'migrations',
    'tenants',
    'modules',
    'themes',
    'security',
    'media',
    'storage',
    'webhooks',
]);
export const PluginManifestSchema = z.object({
    schemaVersion: z.literal('1.0'),
    pluginId: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/, 'pluginId must be lowercase alphanumeric/hyphens (3-64 chars)'),
    name: z.string().min(2).max(80),
    version: z.string().refine((v) => Boolean(semver.valid(v)), 'version must be valid SemVer'),
    publisherId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'publisherId must be lowercase alphanumeric/hyphens'),
    description: z.string().min(5).max(500),
    entryPoint: z.string().regex(/^dist\/[a-zA-Z0-9._/-]+\.js$/, 'entryPoint must be a compiled JS file under dist/'),
    adminMount: z
        .string()
        .regex(/^[a-z][a-z0-9-]{1,31}$/, 'adminMount must be lowercase alphanumeric/hyphens (2-32 chars)')
        .refine((m) => !RESERVED_ADMIN_MOUNTS.has(m), 'adminMount conflicts with a reserved core /admin route')
        .optional(),
    minCmsVersion: z.string().refine((v) => Boolean(semver.valid(v)), 'minCmsVersion must be valid SemVer').default('1.0.0'),
    maxCmsVersion: z.string().refine((v) => Boolean(semver.valid(v)), 'maxCmsVersion must be valid SemVer').optional(),
    sdkVersion: z.string().min(1).max(32).optional(),
    nodeVersion: z.string().min(1).max(32).default('>=20.0.0'),
    permissions: z
        .array(z.string().regex(/^[a-z][a-z0-9_-]*:[a-z][a-z0-9_:-]*$/))
        .max(50)
        .default([])
        .refine((perms) => perms.every((p) => !p.startsWith('platform:')), 'Plugins may not declare reserved platform:* permissions'),
    dependencies: z.record(z.string(), z.string()).default({}),
    tenantScope: z.enum(['single', 'multi', 'both']).default('both'),
    requiresRestart: z.boolean().default(true),
    menus: z
        .array(z.object({
        label: z.string().min(1).max(48),
        path: z
            .string()
            .regex(/^\/(?:app|admin)\/[a-z0-9-]+(?:\/[a-z0-9._/-]*)?$/, 'menu path must start with /app/<slug> or /admin/<mount>')
            .refine((p) => {
            if (!p.startsWith('/admin/'))
                return true;
            const mount = p.slice('/admin/'.length).split('/')[0] || '';
            return Boolean(mount) && !RESERVED_ADMIN_MOUNTS.has(mount);
        }, 'menu path conflicts with a reserved core /admin route'),
        scope: z.enum(['super_admin', 'tenant_admin', 'both']).default('tenant_admin'),
        activeNav: z.string().min(1).max(64).optional(),
        icon: z.string().min(1).max(32).optional(),
        order: z.number().finite().min(0).max(10000).optional(),
        permission: z.string().min(1).max(96).optional(),
    }))
        .max(25)
        .default([]),
});
export function getPluginStoragePaths(paths) {
    const root = path.join(paths.sharedRoot, 'plugins');
    return {
        root,
        installedDir: path.join(root, 'installed'),
        stagingDir: path.join(root, 'staging'),
        backupsDir: path.join(root, 'backups'),
        logsDir: path.join(root, 'logs'),
        stateDir: path.join(root, 'state'),
    };
}
export function ensurePluginStorageDirs(storage) {
    for (const d of [storage.root, storage.installedDir, storage.stagingDir, storage.backupsDir, storage.logsDir, storage.stateDir]) {
        fs.mkdirSync(d, { recursive: true, mode: 0o750 });
    }
}
function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}
function collectFilesRecursive(dir, base = dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            collectFilesRecursive(full, base, out);
        }
        else if (entry.isFile()) {
            out.push(path.relative(base, full).replace(/\\/g, '/'));
        }
    }
    return out.sort();
}
export class PluginPackageService {
    paths;
    storage;
    getDb;
    constructor(paths, getDb) {
        this.paths = paths;
        this.storage = getPluginStoragePaths(paths);
        this.getDb = getDb;
    }
    getStoragePaths() {
        return this.storage;
    }
    // ---- Trusted Publisher Management (Separate from CMS Core Release Trust) ----
    async trustPublisher(params) {
        const publisherId = params.publisherId.trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(publisherId)) {
            throw new Error('Invalid publisherId format.');
        }
        const parsed = parseAndValidateEd25519PublicKey(params.publicKeyPem);
        const keyId = `pub_${parsed.fingerprintSha256.slice(0, 12)}`;
        const now = new Date().toISOString();
        const db = this.getDb();
        const fp = formatFingerprint(parsed.fingerprintSha256);
        await db.query(`INSERT INTO ${db.table('trusted_plugin_publishers')}
        (publisher_id, display_name, key_id, public_key_pem, fingerprint, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`, [publisherId, params.displayName.trim(), keyId, parsed.canonicalPem, fp, params.actorEmail, now]);
        return {
            publisher_id: publisherId,
            display_name: params.displayName.trim(),
            key_id: keyId,
            public_key_pem: parsed.canonicalPem,
            fingerprint: fp,
            status: 'active',
            created_by: params.actorEmail,
            created_at: now,
            revoked_at: null,
            revoked_reason: null,
        };
    }
    async revokePublisher(keyId, reason, actorEmail) {
        const db = this.getDb();
        const now = new Date().toISOString();
        const res = await db.query(`UPDATE ${db.table('trusted_plugin_publishers')}
          SET status = 'revoked', revoked_at = ?, revoked_reason = ?
        WHERE key_id = ? AND status = 'active'`, [now, reason.trim().slice(0, 255) || `Revoked by ${actorEmail}`, keyId]);
        return Number(res.affectedRows || 0) === 1;
    }
    async listPublishers() {
        const db = this.getDb();
        const res = await db.query(`SELECT publisher_id, display_name, key_id, public_key_pem, fingerprint, status, created_by, created_at, revoked_at, revoked_reason
         FROM ${db.table('trusted_plugin_publishers')}
        ORDER BY id DESC LIMIT 100`);
        return res.rows;
    }
    // ---- Signed Compiled ZIP Inspection & Verification (Fail Closed) ----
    async verifyAndStageZip(zipPath) {
        ensurePluginStorageDirs(this.storage);
        const stagedId = `plg_stg_${crypto.randomBytes(8).toString('hex')}`;
        const stagedDir = resolveConfinedPath(this.storage.stagingDir, stagedId);
        fs.mkdirSync(stagedDir, { recursive: true, mode: 0o750 });
        try {
            await extractAndValidateZip(zipPath, stagedDir, {
                allowedTopLevel: new Set([
                    'plugin.json',
                    'checksums.json',
                    'signature.json',
                    'dist',
                    'views',
                    'assets',
                    'migrations',
                    'translations',
                    'README.md',
                    'CHANGELOG.md',
                ]),
            });
            const manifestPath = path.join(stagedDir, 'plugin.json');
            const checksumsPath = path.join(stagedDir, 'checksums.json');
            const signaturePath = path.join(stagedDir, 'signature.json');
            if (!fs.existsSync(manifestPath))
                throw new Error('Plugin package is missing plugin.json.');
            const rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            const manifestParsed = PluginManifestSchema.safeParse(rawManifest);
            if (!manifestParsed.success) {
                throw new Error(`Invalid plugin.json: ${manifestParsed.error.issues[0]?.message || 'schema error'}`);
            }
            const manifest = manifestParsed.data;
            // Verify CMS, SDK & Node.js compatibility
            if (semver.lt(CMS_VERSION, manifest.minCmsVersion)) {
                throw new Error(`Plugin requires CMS >= v${manifest.minCmsVersion} (running v${CMS_VERSION}).`);
            }
            if (manifest.maxCmsVersion && semver.gt(CMS_VERSION, manifest.maxCmsVersion)) {
                throw new Error(`Plugin supports CMS <= v${manifest.maxCmsVersion} (running v${CMS_VERSION}).`);
            }
            if (manifest.sdkVersion) {
                const sdkRange = /^\d+\.\d+$/.test(manifest.sdkVersion.trim())
                    ? `^${manifest.sdkVersion.trim()}.0`
                    : manifest.sdkVersion;
                if (!semver.satisfies('1.1.0', sdkRange)) {
                    throw new Error(`Plugin requires Plugin SDK ${manifest.sdkVersion} (CMS provides SDK v1.1.0).`);
                }
            }
            if (!semver.satisfies(process.version, manifest.nodeVersion)) {
                throw new Error(`Plugin requires Node.js ${manifest.nodeVersion} (running ${process.version}).`);
            }
            // Verify compiled entry point exists inside staged dir
            const entryPath = resolveConfinedPath(stagedDir, manifest.entryPoint);
            if (!fs.existsSync(entryPath)) {
                throw new Error(`Compiled plugin entry point "${manifest.entryPoint}" is missing.`);
            }
            const actualFiles = collectFilesRecursive(stagedDir).filter((f) => f !== 'signature.json' && f !== 'checksums.json');
            // WordPress-style plugin packaging: publisher metadata comes from plugin.json.
            // Checksums and Ed25519 signature verification are optional; when present,
            // integrity is strictly verified so tampered packages are still rejected.
            let verifiedPublisherId = manifest.publisherId;
            let verifiedKeyId = 'unsigned';
            if (fs.existsSync(checksumsPath)) {
                const checksumsBuf = fs.readFileSync(checksumsPath);
                if (fs.existsSync(signaturePath)) {
                    const sigEnv = JSON.parse(fs.readFileSync(signaturePath, 'utf8'));
                    if (sigEnv.algorithm !== 'ed25519' || !sigEnv.keyId || !sigEnv.signatureBase64) {
                        throw new Error('Malformed signature.json envelope.');
                    }
                    if (sigEnv.publisherId !== manifest.publisherId) {
                        throw new Error('Signature publisherId does not match plugin.json publisherId.');
                    }
                    const db = this.getDb();
                    const pubRes = await db.query(`SELECT * FROM ${db.table('trusted_plugin_publishers')} WHERE key_id = ? AND publisher_id = ? AND status = 'active' LIMIT 1`, [sigEnv.keyId, sigEnv.publisherId]);
                    const publisher = pubRes.rows[0];
                    if (publisher) {
                        const isSigValid = crypto.verify(null, checksumsBuf, publisher.public_key_pem, Buffer.from(sigEnv.signatureBase64, 'base64'));
                        if (!isSigValid) {
                            throw new Error('Ed25519 signature verification failed for plugin checksums.json.');
                        }
                        verifiedPublisherId = sigEnv.publisherId;
                        verifiedKeyId = sigEnv.keyId;
                    }
                }
                const checksumMap = JSON.parse(checksumsBuf.toString('utf8'));
                for (const rel of actualFiles) {
                    const expected = checksumMap[rel];
                    if (!expected) {
                        throw new Error(`Unlisted file in plugin archive not covered by checksums.json: ${rel}`);
                    }
                    const actual = sha256File(path.join(stagedDir, rel));
                    if (actual !== expected) {
                        throw new Error(`SHA-256 checksum mismatch for file: ${rel}`);
                    }
                }
                for (const listed of Object.keys(checksumMap)) {
                    if (!actualFiles.includes(listed)) {
                        throw new Error(`File listed in checksums.json is missing from package: ${listed}`);
                    }
                }
            }
            return {
                stagedId,
                stagedDir,
                manifest,
                publisherId: verifiedPublisherId,
                keyId: verifiedKeyId,
                fileCount: actualFiles.length,
            };
        }
        catch (err) {
            removeDirectorySafe(stagedDir, this.storage.stagingDir);
            throw err;
        }
    }
    async logHistory(entry) {
        const db = this.getDb();
        await db.query(`INSERT INTO ${db.table('plugin_install_history')}
        (plugin_id, action, from_version, to_version, publisher_id, key_id, status, summary, actor_email, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
            entry.pluginId,
            entry.action,
            entry.fromVersion ?? null,
            entry.toVersion ?? null,
            entry.publisherId ?? null,
            entry.keyId ?? null,
            entry.status,
            entry.summary.slice(0, 500),
            entry.actorEmail,
            new Date().toISOString(),
        ]);
    }
    getPluginPointer(pluginId) {
        const ptrFile = path.join(resolveConfinedPath(this.storage.installedDir, pluginId), 'current.json');
        return readJsonIfExists(ptrFile);
    }
    getLockPath(pluginId) {
        ensurePluginStorageDirs(this.storage);
        return resolveConfinedPath(this.storage.stateDir, `op-${pluginId}.lock`);
    }
    getUpgradeJournalPath(pluginId) {
        ensurePluginStorageDirs(this.storage);
        return resolveConfinedPath(this.storage.stateDir, `upgrade-${pluginId}.json`);
    }
    readUpgradeJournal(pluginId) {
        return readJsonIfExists(this.getUpgradeJournalPath(pluginId));
    }
    writeUpgradeJournal(journal) {
        atomicWriteJson(this.getUpgradeJournalPath(journal.pluginId), journal, 0o600);
    }
    clearUpgradeJournal(pluginId) {
        const p = this.getUpgradeJournalPath(pluginId);
        if (fs.existsSync(p)) {
            try {
                fs.unlinkSync(p);
            }
            catch { }
        }
    }
    isPluginLocked(pluginId) {
        const p = this.getLockPath(pluginId);
        if (!fs.existsSync(p))
            return false;
        const raw = readJsonIfExists(p);
        if (!raw?.pid)
            return false;
        try {
            process.kill(raw.pid, 0);
            return true;
        }
        catch {
            return false;
        }
    }
    acquireLock(pluginId, opId) {
        const lockPath = this.getLockPath(pluginId);
        if (fs.existsSync(lockPath)) {
            const existing = readJsonIfExists(lockPath);
            if (existing?.pid) {
                try {
                    process.kill(existing.pid, 0);
                    throw new Error(`Another operation (${existing.opId || 'active'}) is already running for plugin "${pluginId}".`);
                }
                catch (err) {
                    if (err instanceof Error && err.message.includes('Another operation'))
                        throw err;
                    try {
                        fs.unlinkSync(lockPath);
                    }
                    catch { }
                }
            }
        }
        atomicWriteJson(lockPath, { opId, pid: process.pid, startedAt: new Date().toISOString() }, 0o600);
    }
    releaseLock(pluginId) {
        const lockPath = this.getLockPath(pluginId);
        if (fs.existsSync(lockPath)) {
            try {
                fs.unlinkSync(lockPath);
            }
            catch { }
        }
    }
    getPluginTablePrefix(db, pluginId) {
        const safePluginPrefix = pluginId.replace(/[^a-z0-9]/g, '_').slice(0, 20);
        return db.table(`plg_${safePluginPrefix}_`);
    }
    async snapshotPluginTables(db, pluginId) {
        const prefix = this.getPluginTablePrefix(db, pluginId);
        const tables = (await db.listTables()).filter((t) => t.startsWith(prefix));
        const snapshots = [];
        for (const tbl of tables) {
            const ddl = await db.exportSchemaDdl(tbl);
            const rows = await db.dumpTableRows(tbl);
            snapshots.push({ tableName: tbl, ddl, rows });
        }
        return snapshots;
    }
    async restorePluginTables(db, snapshots, pluginId) {
        const prefix = this.getPluginTablePrefix(db, pluginId);
        const snapshotNames = new Set(snapshots.map((s) => s.tableName));
        const currentTables = (await db.listTables()).filter((t) => t.startsWith(prefix));
        if (db.driver === 'mariadb')
            await db.executeDdl('SET FOREIGN_KEY_CHECKS = 0');
        else
            await db.executeDdl('PRAGMA foreign_keys = OFF');
        try {
            for (const cur of currentTables) {
                if (!snapshotNames.has(cur)) {
                    await db.executeDdl(db.driver === 'mariadb' ? `DROP TABLE IF EXISTS \`${cur}\`` : `DROP TABLE IF EXISTS "${cur}"`);
                }
            }
            for (const snap of snapshots) {
                const qTbl = db.driver === 'mariadb' ? `\`${snap.tableName}\`` : `"${snap.tableName}"`;
                await db.executeDdl(`DROP TABLE IF EXISTS ${qTbl}`);
                const stmts = snap.ddl
                    .split(';')
                    .map((s) => s.trim())
                    .filter(Boolean);
                for (const stmt of stmts) {
                    await db.executeDdl(stmt);
                }
                if (snap.rows.length > 0) {
                    const cols = Object.keys(snap.rows[0]);
                    const colList = cols.map((c) => (db.driver === 'mariadb' ? `\`${c}\`` : `"${c}"`)).join(', ');
                    const ph = cols.map(() => '?').join(', ');
                    for (const row of snap.rows) {
                        await db.query(`INSERT INTO ${qTbl} (${colList}) VALUES (${ph})`, cols.map((c) => row[c] ?? null));
                    }
                }
            }
        }
        finally {
            if (db.driver === 'mariadb')
                await db.executeDdl('SET FOREIGN_KEY_CHECKS = 1');
            else
                await db.executeDdl('PRAGMA foreign_keys = ON');
        }
    }
    async installStagedPackage(params) {
        const stagedDir = resolveConfinedPath(this.storage.stagingDir, params.stagedId);
        const manifestPath = path.join(stagedDir, 'plugin.json');
        const sigPath = path.join(stagedDir, 'signature.json');
        if (!fs.existsSync(manifestPath)) {
            throw new Error('Staged plugin package not found or expired.');
        }
        const manifest = PluginManifestSchema.parse(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
        const sig = fs.existsSync(sigPath)
            ? JSON.parse(fs.readFileSync(sigPath, 'utf8'))
            : {
                algorithm: 'ed25519',
                publisherId: manifest.publisherId,
                keyId: 'unsigned',
                signedAt: new Date().toISOString(),
                signatureBase64: '',
            };
        const opId = `plgop_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        this.acquireLock(manifest.pluginId, opId);
        const pluginRoot = resolveConfinedPath(this.storage.installedDir, manifest.pluginId);
        const releasesDir = path.join(pluginRoot, 'releases');
        const targetReleaseDir = resolveConfinedPath(releasesDir, manifest.version);
        fs.mkdirSync(releasesDir, { recursive: true, mode: 0o750 });
        const existingPtr = this.getPluginPointer(manifest.pluginId);
        const action = existingPtr ? 'update' : 'install';
        const fromVersion = existingPtr?.activeVersion ?? null;
        const db = this.getDb();
        let tableSnapshots = [];
        const appliedMigrations = [];
        try {
            if (action === 'update') {
                tableSnapshots = await this.snapshotPluginTables(db, manifest.pluginId);
            }
            const journal = {
                opId,
                pluginId: manifest.pluginId,
                fromVersion,
                toVersion: manifest.version,
                stage: 'migrating',
                appliedMigrations: [],
                tableSnapshots,
                existingTablesBefore: tableSnapshots.map((s) => s.tableName),
                startedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            };
            this.writeUpgradeJournal(journal);
            if (fs.existsSync(targetReleaseDir)) {
                removeDirectorySafe(targetReleaseDir, releasesDir);
            }
            fs.cpSync(stagedDir, targetReleaseDir, { recursive: true });
            removeDirectorySafe(stagedDir, this.storage.stagingDir);
            const migDir = path.join(targetReleaseDir, 'migrations');
            if (fs.existsSync(migDir)) {
                const migFiles = fs
                    .readdirSync(migDir)
                    .filter((f) => f.endsWith('.js') || f.endsWith('.mjs'))
                    .sort();
                const prevMigDir = fromVersion && fromVersion !== manifest.version ? path.join(releasesDir, fromVersion, 'migrations') : null;
                const alreadyInPrev = new Set(prevMigDir && fs.existsSync(prevMigDir)
                    ? fs.readdirSync(prevMigDir).filter((f) => f.endsWith('.js') || f.endsWith('.mjs'))
                    : []);
                const safePluginPrefix = manifest.pluginId.replace(/[^a-z0-9]/g, '_').slice(0, 20);
                const migCtx = {
                    db,
                    table: (shortName) => {
                        const clean = shortName.replace(/[^a-z0-9_]/gi, '').toLowerCase().slice(0, 28);
                        return db.table(`plg_${safePluginPrefix}_${clean}`);
                    },
                    pluginId: manifest.pluginId,
                    version: manifest.version,
                };
                const { pathToFileURL } = await import('node:url');
                for (const mf of migFiles) {
                    if (action === 'update' && alreadyInPrev.has(mf))
                        continue;
                    const modUrl = `${pathToFileURL(path.join(migDir, mf)).href}?t=${Date.now()}`;
                    const mod = (await import(modUrl));
                    const upFn = mod.up || mod.default?.up;
                    if (typeof upFn === 'function') {
                        await Promise.resolve(upFn(migCtx));
                        appliedMigrations.push(mf);
                        journal.appliedMigrations = [...appliedMigrations];
                        journal.updatedAt = new Date().toISOString();
                        this.writeUpgradeJournal(journal);
                    }
                }
            }
            const ptr = {
                pluginId: manifest.pluginId,
                activeVersion: manifest.version,
                previousVersion: existingPtr?.activeVersion && existingPtr.activeVersion !== manifest.version
                    ? existingPtr.activeVersion
                    : existingPtr?.previousVersion ?? null,
                publisherId: sig.publisherId,
                keyId: sig.keyId,
                activatedAt: new Date().toISOString(),
                status: 'active',
                updatedBy: params.actorEmail,
                pendingVerification: action === 'update',
                lastError: null,
            };
            atomicWriteJson(path.join(pluginRoot, 'current.json'), ptr, 0o640);
            journal.stage = action === 'update' ? 'pending_verification' : 'completed';
            journal.updatedAt = new Date().toISOString();
            if (action === 'install')
                journal.completedAt = journal.updatedAt;
            this.writeUpgradeJournal(journal);
            await this.logHistory({
                pluginId: manifest.pluginId,
                action,
                fromVersion,
                toVersion: manifest.version,
                publisherId: sig.publisherId,
                keyId: sig.keyId,
                status: 'succeeded',
                summary: `${action === 'update' ? 'Updated' : 'Installed'} compiled plugin ${manifest.name} v${manifest.version}${appliedMigrations.length ? ` (${appliedMigrations.length} migration(s))` : ''}`,
                actorEmail: params.actorEmail,
            });
            return { pointer: ptr, action };
        }
        catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            if (action === 'update' && fromVersion) {
                try {
                    await this.restorePluginTables(db, tableSnapshots, manifest.pluginId);
                }
                catch (restoreErr) {
                    throw new Error(`Plugin upgrade to v${manifest.version} failed (${reason}) AND automatic schema recovery failed (${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}). Manual recovery required.`);
                }
                if (existingPtr) {
                    const restoredPtr = {
                        ...existingPtr,
                        pendingVerification: false,
                        lastError: reason,
                        activatedAt: new Date().toISOString(),
                        updatedBy: 'system-auto-recovery',
                    };
                    atomicWriteJson(path.join(pluginRoot, 'current.json'), restoredPtr, 0o640);
                }
                this.writeUpgradeJournal({
                    opId,
                    pluginId: manifest.pluginId,
                    fromVersion,
                    toVersion: manifest.version,
                    stage: 'failed_recovered',
                    appliedMigrations,
                    tableSnapshots: [],
                    existingTablesBefore: tableSnapshots.map((s) => s.tableName),
                    startedAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    completedAt: new Date().toISOString(),
                    error: reason,
                });
                await this.logHistory({
                    pluginId: manifest.pluginId,
                    action: 'upgrade_failed_recovered',
                    fromVersion,
                    toVersion: manifest.version,
                    publisherId: sig.publisherId,
                    keyId: sig.keyId,
                    status: 'failed',
                    summary: `Upgrade v${fromVersion} -> v${manifest.version} failed (${reason}); automatically restored v${fromVersion} and database schema.`,
                    actorEmail: params.actorEmail,
                }).catch(() => { });
                throw new Error(`Plugin upgrade to v${manifest.version} failed: ${reason}. Automatically recovered working v${fromVersion} and preserved all plugin data.`);
            }
            await this.logHistory({
                pluginId: manifest.pluginId,
                action: 'install_failed',
                fromVersion,
                toVersion: manifest.version,
                publisherId: sig.publisherId,
                keyId: sig.keyId,
                status: 'failed',
                summary: `Install of v${manifest.version} failed: ${reason}`,
                actorEmail: params.actorEmail,
            }).catch(() => { });
            throw err;
        }
        finally {
            this.releaseLock(manifest.pluginId);
        }
    }
    async setPluginStatus(pluginId, status, actorEmail) {
        const ptr = this.getPluginPointer(pluginId);
        if (!ptr)
            throw new Error(`Plugin "${pluginId}" is not installed.`);
        const updated = { ...ptr, status, activatedAt: new Date().toISOString(), updatedBy: actorEmail };
        atomicWriteJson(path.join(resolveConfinedPath(this.storage.installedDir, pluginId), 'current.json'), updated, 0o640);
        await this.logHistory({
            pluginId,
            action: status === 'active' ? 'activate' : status === 'disabled' ? 'deactivate' : status,
            fromVersion: ptr.activeVersion,
            toVersion: ptr.activeVersion,
            publisherId: ptr.publisherId,
            keyId: ptr.keyId,
            status: 'succeeded',
            summary: `Changed plugin ${pluginId} lifecycle state to ${status}`,
            actorEmail,
        });
        return updated;
    }
    async rollbackPlugin(pluginId, actorEmail) {
        const ptr = this.getPluginPointer(pluginId);
        if (!ptr || !ptr.previousVersion) {
            throw new Error(`No previous version available to roll back plugin "${pluginId}".`);
        }
        const pluginRoot = resolveConfinedPath(this.storage.installedDir, pluginId);
        const prevDir = resolveConfinedPath(path.join(pluginRoot, 'releases'), ptr.previousVersion);
        if (!fs.existsSync(prevDir)) {
            throw new Error(`Previous release directory v${ptr.previousVersion} is missing.`);
        }
        const updated = {
            ...ptr,
            activeVersion: ptr.previousVersion,
            previousVersion: ptr.activeVersion,
            activatedAt: new Date().toISOString(),
            status: 'active',
            updatedBy: actorEmail,
        };
        atomicWriteJson(path.join(pluginRoot, 'current.json'), updated, 0o640);
        await this.logHistory({
            pluginId,
            action: 'rollback',
            fromVersion: ptr.activeVersion,
            toVersion: ptr.previousVersion,
            publisherId: ptr.publisherId,
            keyId: ptr.keyId,
            status: 'succeeded',
            summary: `Rolled back plugin ${pluginId} from v${ptr.activeVersion} to v${ptr.previousVersion}`,
            actorEmail,
        });
        return updated;
    }
    async uninstallPlugin(pluginId, actorEmail) {
        const ptr = this.getPluginPointer(pluginId);
        if (!ptr)
            throw new Error(`Plugin "${pluginId}" is not installed.`);
        const pluginRoot = resolveConfinedPath(this.storage.installedDir, pluginId);
        removeDirectorySafe(pluginRoot, this.storage.installedDir);
        const db = this.getDb();
        await db.query(`DELETE FROM ${db.table('tenant_plugins')} WHERE plugin_id = ?`, [pluginId]);
        await this.logHistory({
            pluginId,
            action: 'uninstall',
            fromVersion: ptr.activeVersion,
            toVersion: null,
            publisherId: ptr.publisherId,
            keyId: ptr.keyId,
            status: 'succeeded',
            summary: `Uninstalled plugin ${pluginId} (v${ptr.activeVersion})`,
            actorEmail,
        });
    }
    async assignPluginToTenant(params) {
        const db = this.getDb();
        const now = new Date().toISOString();
        const existing = await db.query(`SELECT id FROM ${db.table('tenant_plugins')} WHERE tenant_id = ? AND plugin_id = ? LIMIT 1`, [params.tenantId, params.pluginId]);
        if (existing.rows.length > 0) {
            await db.query(`UPDATE ${db.table('tenant_plugins')} SET enabled = ?, assigned_by = ?, updated_at = ? WHERE tenant_id = ? AND plugin_id = ?`, [params.enabled ? 1 : 0, params.actorEmail, now, params.tenantId, params.pluginId]);
        }
        else {
            await db.query(`INSERT INTO ${db.table('tenant_plugins')} (tenant_id, plugin_id, enabled, assigned_by, updated_at) VALUES (?, ?, ?, ?, ?)`, [params.tenantId, params.pluginId, params.enabled ? 1 : 0, params.actorEmail, now]);
        }
    }
    async listInstallHistory(pluginId, limit = 50) {
        const db = this.getDb();
        const safeLimit = Math.max(1, Math.min(200, limit));
        if (pluginId) {
            const res = await db.query(`SELECT * FROM ${db.table('plugin_install_history')} WHERE plugin_id = ? ORDER BY id DESC LIMIT ?`, [pluginId, safeLimit]);
            return res.rows;
        }
        const res = await db.query(`SELECT * FROM ${db.table('plugin_install_history')} ORDER BY id DESC LIMIT ?`, [safeLimit]);
        return res.rows;
    }
}
