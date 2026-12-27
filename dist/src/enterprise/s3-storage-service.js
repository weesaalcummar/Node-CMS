import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256File } from '../updater/crypto.js';
function isBlockedInternalHost(hostname) {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!h)
        return true;
    if (h === 'localhost' ||
        h === '0.0.0.0' ||
        h === '::' ||
        h === '::1' ||
        h === 'metadata.google.internal' ||
        h.endsWith('.local') ||
        h.endsWith('.internal')) {
        return true;
    }
    const m4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
    if (m4) {
        const a = Number(m4[1]);
        const b = Number(m4[2]);
        if (a === 10 || a === 127 || a === 0)
            return true;
        if (a === 169 && b === 254)
            return true;
        if (a === 172 && b >= 16 && b <= 31)
            return true;
        if (a === 192 && b === 168)
            return true;
    }
    return false;
}
export function validateStorageEndpoint(rawEndpoint) {
    let u;
    try {
        u = new URL(rawEndpoint.trim());
    }
    catch {
        throw new Error('Provide a valid S3 / Cloudflare R2 endpoint URL.');
    }
    const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    if (process.env.BH_ALLOW_LOCAL_S3_TEST === 'true' && isLoopback) {
        return u;
    }
    if (u.protocol !== 'https:') {
        throw new Error('Cloud storage endpoints must use https://.');
    }
    if (isBlockedInternalHost(u.hostname)) {
        throw new Error('Cloud storage endpoint cannot target internal or metadata networks.');
    }
    return u;
}
function defaultStorageConfig() {
    return {
        providerType: 'local',
        providerLabel: 'Local Disk Storage',
        bucket: '',
        region: 'auto',
        accountId: '',
        endpoint: '',
        forcePathStyle: true,
        prefix: '',
        accessKeySecretId: null,
        secretKeySecretId: null,
        lastVerifiedAt: null,
    };
}
function normalizeStorageConfig(raw) {
    const base = defaultStorageConfig();
    if (!raw)
        return base;
    try {
        const parsed = JSON.parse(raw);
        return {
            ...base,
            ...parsed,
            forcePathStyle: parsed.forcePathStyle !== false,
        };
    }
    catch {
        return base;
    }
}
export async function getStorageState(ctx) {
    const db = ctx.dbManager.get();
    const res = await db.query(`SELECT active_provider, central_status, central_config_json
       FROM ${db.table('detachable_modules')}
      WHERE module_key = 'storage'
      LIMIT 1`);
    const row = res.rows[0];
    const cfg = normalizeStorageConfig(row?.central_config_json);
    const activeProvider = row?.active_provider === 'central' && cfg.providerType !== 'local' ? cfg.providerType : 'local';
    return {
        activeProvider,
        centralStatus: row?.central_status || 'not_configured',
        hasAccessKey: Boolean(cfg.accessKeySecretId),
        hasSecretKey: Boolean(cfg.secretKeySecretId),
        config: cfg,
    };
}
function awsEncodeRfc3986(str) {
    return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
function hmacSha256(key, data) {
    return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}
function buildObjectUrlAndPath(cfg, objectKey) {
    const baseUrl = validateStorageEndpoint(cfg.endpoint);
    const bucket = cfg.bucket.trim();
    const keyClean = (objectKey || '').replace(/^\/+/, '');
    let fullPath;
    if (cfg.forcePathStyle) {
        fullPath = keyClean ? `/${bucket}/${keyClean}` : `/${bucket}`;
    }
    else {
        baseUrl.hostname = `${bucket}.${baseUrl.hostname}`;
        fullPath = keyClean ? `/${keyClean}` : '/';
    }
    const encodedPath = fullPath
        .split('/')
        .map((seg) => awsEncodeRfc3986(seg))
        .join('/');
    baseUrl.pathname = encodedPath || '/';
    return { url: baseUrl, canonicalUri: baseUrl.pathname };
}
async function signedS3Fetch(params) {
    const { url, canonicalUri } = buildObjectUrlAndPath(params.cfg, params.objectKey);
    const queryEntries = Object.entries(params.queryParams || {}).sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of queryEntries) {
        url.searchParams.set(k, v);
    }
    const canonicalQuery = queryEntries
        .map(([k, v]) => `${awsEncodeRfc3986(k)}=${awsEncodeRfc3986(v)}`)
        .join('&');
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const region = (params.cfg.region || 'auto').trim() || 'auto';
    const payloadHash = crypto
        .createHash('sha256')
        .update(params.body || Buffer.alloc(0))
        .digest('hex');
    const headerMap = {
        host: url.host,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
    };
    if (params.contentType) {
        headerMap['content-type'] = params.contentType;
    }
    const sortedHeaderKeys = Object.keys(headerMap).sort();
    const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap[k].trim()}\n`).join('');
    const signedHeaders = sortedHeaderKeys.join(';');
    const canonicalRequest = [
        params.method,
        canonicalUri,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        scope,
        crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
    ].join('\n');
    const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
        const fetchHeaders = {
            'x-amz-content-sha256': payloadHash,
            'x-amz-date': amzDate,
            Authorization: authorization,
        };
        if (params.contentType) {
            fetchHeaders['Content-Type'] = params.contentType;
        }
        const res = await fetch(url.toString(), {
            method: params.method,
            headers: fetchHeaders,
            body: params.body ? new Uint8Array(params.body) : undefined,
            signal: controller.signal,
        });
        const arr = Buffer.from(await res.arrayBuffer());
        return {
            ok: res.ok,
            status: res.status,
            headers: res.headers,
            body: arr,
            errorText: res.ok ? undefined : arr.toString('utf8').slice(0, 400),
        };
    }
    finally {
        clearTimeout(timer);
    }
}
async function resolveStorageCredentials(ctx, cfg) {
    if (!cfg.accessKeySecretId || !cfg.secretKeySecretId) {
        throw new Error('Cloud storage Access Key ID and Secret Access Key are not configured in Secrets Vault.');
    }
    const [accessKeyId, secretAccessKey] = await Promise.all([
        ctx.vault.getPlaintextForService(cfg.accessKeySecretId),
        ctx.vault.getPlaintextForService(cfg.secretKeySecretId),
    ]);
    if (!accessKeyId || !secretAccessKey) {
        throw new Error('Stored cloud storage credentials are missing or revoked in Secrets Vault.');
    }
    return { accessKeyId, secretAccessKey };
}
export async function saveStorageConfiguration(ctx, input, actorEmail) {
    const existing = await getStorageState(ctx);
    const providerType = input.providerType === 'cloudflare_r2' || input.providerType === 'amazon_s3' || input.providerType === 's3_compatible'
        ? input.providerType
        : 'cloudflare_r2';
    const bucket = String(input.bucket || '').trim();
    if (!bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
        throw new Error('Enter a valid S3 / R2 bucket name (3–63 lowercase characters, numbers, hyphens, or dots).');
    }
    const accountId = String(input.accountId || '').trim();
    let region = String(input.region || '').trim();
    let endpoint = String(input.endpoint || '').trim();
    if (providerType === 'cloudflare_r2') {
        if (!endpoint && !accountId) {
            throw new Error('Cloudflare R2 requires either an Account ID or an explicit R2 S3 API endpoint.');
        }
        if (!endpoint) {
            endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
        }
        region = region || 'auto';
    }
    else if (providerType === 'amazon_s3') {
        region = region || 'us-east-1';
        if (!endpoint) {
            endpoint = `https://s3.${region}.amazonaws.com`;
        }
    }
    else {
        if (!endpoint) {
            throw new Error('Custom S3-compatible providers require an explicit HTTPS endpoint URL.');
        }
        region = region || 'us-east-1';
    }
    const safeEndpoint = validateStorageEndpoint(endpoint).toString().replace(/\/+$/, '');
    const providerLabel = providerType === 'cloudflare_r2'
        ? 'Cloudflare R2'
        : providerType === 'amazon_s3'
            ? 'Amazon S3'
            : 'S3-Compatible Object Storage';
    let accessKeySecretId = existing.config.accessKeySecretId;
    let secretKeySecretId = existing.config.secretKeySecretId;
    const newAccessKey = String(input.accessKeyId || '').trim();
    const newSecretKey = String(input.secretAccessKey || '').trim();
    if (newAccessKey) {
        accessKeySecretId = await ctx.vault.store({
            name: 'storage_provider_access_key',
            value: newAccessKey,
            scope: 'module:storage',
            providerTag: providerType,
            actorEmail,
        });
    }
    if (newSecretKey) {
        secretKeySecretId = await ctx.vault.store({
            name: 'storage_provider_secret_key',
            value: newSecretKey,
            scope: 'module:storage',
            providerTag: providerType,
            actorEmail,
        });
    }
    if (!accessKeySecretId || !secretKeySecretId) {
        throw new Error('Access Key ID and Secret Access Key are required.');
    }
    const configId = `scfg_${crypto.randomBytes(6).toString('hex')}`;
    const nextConfig = {
        configId,
        providerType,
        providerLabel,
        bucket,
        region,
        accountId,
        endpoint: safeEndpoint,
        forcePathStyle: input.forcePathStyle !== false,
        prefix: String(input.prefix || '').trim().replace(/^\/+|\/+$/g, ''),
        accessKeySecretId,
        secretKeySecretId,
        lastVerifiedAt: null,
    };
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    await db.query(`UPDATE ${db.table('detachable_modules')}
        SET central_provider = ?,
            central_status = 'testing',
            central_config_json = ?,
            last_test_result = ?,
            updated_at = ?
      WHERE module_key = 'storage'`, [
        `${providerLabel} (${bucket})`,
        JSON.stringify(nextConfig),
        'Credentials encrypted in Secrets Vault. Run Live Bucket Test to verify read/write/delete.',
        now,
    ]);
    // Persist provider-keyed AND versioned config snapshot so historical objects remain accessible even across different buckets of the same provider type
    const verKey = `storage_config_ver:${configId}`;
    await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, 'storage_providers', ?)`, [verKey, JSON.stringify(nextConfig), now]);
    const provKey = `storage_provider_cfg:${providerType}`;
    const exProv = await db.query(`SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [provKey]);
    if (exProv.rows[0]) {
        await db.query(`UPDATE ${db.table('settings')} SET setting_value = ?, updated_at = ? WHERE setting_key = ?`, [JSON.stringify(nextConfig), now, provKey]);
    }
    else {
        await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, 'storage_providers', ?)`, [provKey, JSON.stringify(nextConfig), now]);
    }
    await db.query(`INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('storage', 'configure_cloud', 'testing', ?, ?, ?)`, [actorEmail, `Configured ${providerLabel} bucket "${bucket}" (${region}) with Vault-encrypted credentials.`, now]);
    await ctx.audit.log({
        eventType: 'module.storage.configure_cloud',
        actorEmail,
        summary: `Configured ${providerLabel} storage bucket ${bucket}`,
        metadata: { providerType, bucket, region, endpoint: safeEndpoint },
    });
    return nextConfig;
}
function buildTenantObjectKey(cfg, tenantId, storedRef) {
    const cleanRef = storedRef.replace(/^\/+/, '');
    const tenantPart = cleanRef.startsWith(`${tenantId}/`) ? `tenants/${cleanRef}` : `tenants/${tenantId}/${cleanRef}`;
    return cfg.prefix ? `${cfg.prefix}/${tenantPart}` : tenantPart;
}
export async function testStorageConnection(ctx, actorEmail) {
    const state = await getStorageState(ctx);
    const cfg = state.config;
    if (!cfg.bucket || !cfg.endpoint || cfg.providerType === 'local') {
        throw new Error('Save Cloudflare R2 or Amazon S3 configuration first.');
    }
    const { accessKeyId, secretAccessKey } = await resolveStorageCredentials(ctx, cfg);
    // 1. Verify ListObjectsV2 against bucket
    const listRes = await signedS3Fetch({
        cfg,
        accessKeyId,
        secretAccessKey,
        method: 'GET',
        queryParams: { 'list-type': '2', 'max-keys': '1' },
    });
    if (!listRes.ok) {
        throw new Error(`Bucket listing failed (HTTP ${listRes.status}): ${listRes.errorText || 'Check bucket, endpoint, and credentials.'}`);
    }
    // 2. Verify PutObject + GetObject + DeleteObject round-trip
    const probeKey = `${cfg.prefix ? `${cfg.prefix}/` : ''}_bh_probe/check_${Date.now()}.txt`;
    const probePayload = Buffer.from(`baskethunt-probe-${Date.now()}`, 'utf8');
    const putRes = await signedS3Fetch({
        cfg,
        accessKeyId,
        secretAccessKey,
        method: 'PUT',
        objectKey: probeKey,
        body: probePayload,
        contentType: 'text/plain',
    });
    if (!putRes.ok) {
        throw new Error(`Test object write failed (HTTP ${putRes.status}): ${putRes.errorText || ''}`);
    }
    const getRes = await signedS3Fetch({
        cfg,
        accessKeyId,
        secretAccessKey,
        method: 'GET',
        objectKey: probeKey,
    });
    if (!getRes.ok || getRes.body.toString('utf8') !== probePayload.toString('utf8')) {
        throw new Error(`Test object readback verification failed (HTTP ${getRes.status}).`);
    }
    await signedS3Fetch({
        cfg,
        accessKeyId,
        secretAccessKey,
        method: 'DELETE',
        objectKey: probeKey,
    });
    const now = new Date().toISOString();
    const nextConfig = { ...cfg, lastVerifiedAt: now };
    const db = ctx.dbManager.get();
    await db.query(`UPDATE ${db.table('detachable_modules')}
        SET central_status = 'verified',
            central_config_json = ?,
            last_test_at = ?,
            last_test_result = ?,
            updated_at = ?
      WHERE module_key = 'storage'`, [
        JSON.stringify(nextConfig),
        now,
        `${cfg.providerLabel} bucket "${cfg.bucket}" read/write/delete probe passed.`,
        now,
    ]);
    await db.query(`INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('storage', 'test_cloud', 'verified', ?, ?, ?)`, [actorEmail, `Verified ${cfg.providerLabel} bucket "${cfg.bucket}" (List/Put/Get/Delete passed).`, now]);
    await ctx.audit.log({
        eventType: 'module.storage.test_cloud',
        actorEmail,
        summary: `Verified ${cfg.providerLabel} bucket ${cfg.bucket}`,
    });
    return { providerLabel: cfg.providerLabel, bucket: cfg.bucket };
}
export async function activateCloudStorage(ctx, actorEmail) {
    const state = await getStorageState(ctx);
    if (state.centralStatus !== 'verified' || !state.config.lastVerifiedAt) {
        throw new Error('Run and pass the Live Bucket Read/Write/Delete test before activating cloud storage.');
    }
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    await db.query(`UPDATE ${db.table('detachable_modules')}
        SET active_provider = 'central',
            health_status = 'central_connected',
            central_status = 'verified',
            removal_unlocked = 1,
            blockers_json = '[]',
            last_verified_at = COALESCE(last_verified_at, ?),
            updated_at = ?
      WHERE module_key = 'storage'`, [now, now]);
    await db.query(`INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('storage', 'activate_cloud', 'verified', ?, ?, ?)`, [actorEmail, `Switched active storage writes/reads to ${state.config.providerLabel} (${state.config.bucket}). Local originals preserved.`, now]);
    await ctx.audit.log({
        eventType: 'module.storage.activate_cloud',
        actorEmail,
        summary: `Activated ${state.config.providerLabel} cloud storage (${state.config.bucket})`,
    });
}
export async function resetToLocalStorage(ctx, actorEmail) {
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    await db.query(`UPDATE ${db.table('detachable_modules')}
        SET active_provider = 'local',
            local_status = 'local_active',
            health_status = 'local_active',
            removal_unlocked = 0,
            updated_at = ?
      WHERE module_key = 'storage'`, [now]);
    await db.query(`INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('storage', 'reset_local', 'local_active', ?, 'Switched new uploads back to Local Storage.', ?)`, [actorEmail, now]);
}
export async function uploadObjectToCloud(params) {
    const state = await getStorageState(params.ctx);
    const cfg = state.config;
    const { accessKeyId, secretAccessKey } = await resolveStorageCredentials(params.ctx, cfg);
    const objectKey = buildTenantObjectKey(cfg, params.tenantId, params.storedRef);
    const res = await signedS3Fetch({
        cfg,
        accessKeyId,
        secretAccessKey,
        method: 'PUT',
        objectKey,
        body: params.data,
        contentType: params.contentType || 'application/octet-stream',
    });
    if (!res.ok) {
        throw new Error(`Cloud object upload failed (HTTP ${res.status}): ${res.errorText || ''}`);
    }
    const etag = res.headers.get('etag')?.replace(/"/g, '') || null;
    return { bucket: cfg.bucket, objectKey, etag };
}
async function getStorageConfigForProvider(ctx, provider, providerConfigId) {
    const db = ctx.dbManager.get();
    if (providerConfigId) {
        const verRes = await db.query(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [`storage_config_ver:${providerConfigId}`]);
        if (verRes.rows[0]?.setting_value) {
            return normalizeStorageConfig(verRes.rows[0].setting_value);
        }
    }
    if (provider && provider !== 'local') {
        const res = await db.query(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [`storage_provider_cfg:${provider}`]);
        if (res.rows[0]?.setting_value) {
            return normalizeStorageConfig(res.rows[0].setting_value);
        }
    }
    return (await getStorageState(ctx)).config;
}
export async function downloadObjectFromCloud(params) {
    const cfg = await getStorageConfigForProvider(params.ctx, params.provider, params.providerConfigId);
    if (!cfg.bucket || !cfg.endpoint || !cfg.accessKeySecretId || !cfg.secretKeySecretId) {
        return null;
    }
    const { accessKeyId, secretAccessKey } = await resolveStorageCredentials(params.ctx, cfg);
    const objectKey = params.storageRef.startsWith('tenants/') || (cfg.prefix && params.storageRef.startsWith(`${cfg.prefix}/`))
        ? params.storageRef
        : buildTenantObjectKey(cfg, params.tenantId, params.storageRef);
    const res = await signedS3Fetch({
        cfg,
        accessKeyId,
        secretAccessKey,
        method: 'GET',
        objectKey,
    });
    if (!res.ok)
        return null;
    return {
        body: res.body,
        contentType: res.headers.get('content-type'),
    };
}
export async function deleteObjectFromCloud(params) {
    const cfg = await getStorageConfigForProvider(params.ctx, params.provider, params.providerConfigId);
    if (!cfg.bucket || !cfg.endpoint || !cfg.accessKeySecretId || !cfg.secretKeySecretId) {
        return false;
    }
    const { accessKeyId, secretAccessKey } = await resolveStorageCredentials(params.ctx, cfg);
    const objectKey = params.storageRef.startsWith('tenants/') || (cfg.prefix && params.storageRef.startsWith(`${cfg.prefix}/`))
        ? params.storageRef
        : buildTenantObjectKey(cfg, params.tenantId, params.storageRef);
    const res = await signedS3Fetch({
        cfg,
        accessKeyId,
        secretAccessKey,
        method: 'DELETE',
        objectKey,
    });
    return res.ok || res.status === 404 || res.status === 204;
}
export async function migrateLocalTenantFilesToCloud(ctx, tenantId, actorEmail) {
    const state = await getStorageState(ctx);
    const cfg = state.config;
    if (state.centralStatus !== 'verified' || cfg.providerType === 'local') {
        throw new Error('Verify Cloudflare R2 or Amazon S3 connection before migrating local files.');
    }
    const db = ctx.dbManager.get();
    const filesRes = await db.query(`SELECT file_id, tenant_id, storage_ref, provider, mime_type, checksum_sha256
       FROM ${db.table('storage_files')}
      WHERE tenant_id = ? AND provider = 'local'
      ORDER BY id ASC`, [tenantId]);
    const mediaRoot = path.resolve(ctx.paths.storageDir, 'media');
    let migrated = 0;
    let skipped = 0;
    let failed = 0;
    for (const row of filesRes.rows) {
        const localPath = path.resolve(mediaRoot, row.storage_ref);
        if (!localPath.startsWith(mediaRoot + path.sep) || !fs.existsSync(localPath)) {
            skipped++;
            continue;
        }
        try {
            const buf = fs.readFileSync(localPath);
            const localChecksum = await sha256File(localPath);
            if (row.checksum_sha256 && localChecksum !== row.checksum_sha256) {
                failed++;
                continue;
            }
            const up = await uploadObjectToCloud({
                ctx,
                tenantId: row.tenant_id,
                storedRef: row.storage_ref,
                data: buf,
                contentType: row.mime_type,
            });
            // Independent remote integrity verification before marking migration successful
            const verifiedObj = await downloadObjectFromCloud({
                ctx,
                tenantId: row.tenant_id,
                storageRef: up.objectKey,
                provider: cfg.providerType,
            });
            if (!verifiedObj || crypto.createHash('sha256').update(verifiedObj.body).digest('hex') !== localChecksum) {
                failed++;
                continue;
            }
            // Preserve local original file on disk, update DB provider + cloud ref metadata
            await db.query(`UPDATE ${db.table('storage_files')}
            SET provider = ?, bucket = ?, etag = ?
          WHERE file_id = ? AND tenant_id = ?`, [cfg.providerType, up.bucket, up.etag, row.file_id, row.tenant_id]);
            migrated++;
        }
        catch {
            failed++;
        }
    }
    const now = new Date().toISOString();
    await db.query(`INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('storage', 'migrate_local', ?, ?, ?, ?)`, [
        failed === 0 ? 'verified' : 'degraded',
        actorEmail,
        `Migrated ${migrated}/${filesRes.rows.length} objects to ${cfg.providerLabel} (skipped: ${skipped}, failed: ${failed}; local originals preserved).`,
        now,
    ]);
    await ctx.audit.log({
        eventType: 'module.storage.migrate_local',
        tenantId,
        actorEmail,
        summary: `Migrated ${migrated} local files to ${cfg.providerLabel}`,
        metadata: { total: filesRes.rows.length, migrated, skipped, failed },
    });
    return { total: filesRes.rows.length, migrated, skipped, failed };
}
export function signStorageDownloadToken(ctx, fileId, tenantId, ttlSeconds = 300) {
    const exp = Math.floor(Date.now() / 1000) + Math.min(3600, Math.max(30, ttlSeconds));
    const payload = Buffer.from(JSON.stringify({ fileId, tenantId, exp }), 'utf8').toString('base64url');
    const secret = ctx.configStore.getSessionSecret();
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
}
export function verifyStorageDownloadToken(ctx, token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 2)
        return { valid: false, reason: 'Malformed download token.' };
    const [payload, sig] = parts;
    if (!payload || !sig)
        return { valid: false, reason: 'Malformed download token.' };
    const secret = ctx.configStore.getSessionSecret();
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { valid: false, reason: 'Invalid download token signature.' };
    }
    try {
        const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!parsed.fileId || !parsed.tenantId || !parsed.exp) {
            return { valid: false, reason: 'Incomplete token payload.' };
        }
        if (Math.floor(Date.now() / 1000) > parsed.exp) {
            return { valid: false, reason: 'Download token has expired.' };
        }
        return { valid: true, fileId: parsed.fileId, tenantId: parsed.tenantId };
    }
    catch {
        return { valid: false, reason: 'Invalid token encoding.' };
    }
}
export async function reconcileTenantStorage(ctx, tenantId) {
    const db = ctx.dbManager.get();
    const rows = await db.query(`SELECT file_id, storage_ref, provider, checksum_sha256 FROM ${db.table('storage_files')} WHERE tenant_id = ?`, [tenantId]);
    const mediaRoot = path.resolve(ctx.paths.storageDir, 'media');
    let verified = 0;
    let missing = 0;
    let mismatches = 0;
    for (const r of rows.rows) {
        if (r.provider === 'local') {
            const localPath = path.resolve(mediaRoot, r.storage_ref);
            if (!localPath.startsWith(mediaRoot + path.sep) || !fs.existsSync(localPath)) {
                missing++;
                continue;
            }
            const sum = await sha256File(localPath);
            if (r.checksum_sha256 && sum !== r.checksum_sha256) {
                mismatches++;
            }
            else {
                verified++;
            }
        }
        else {
            try {
                const obj = await downloadObjectFromCloud({ ctx, tenantId, storageRef: r.storage_ref, provider: r.provider });
                if (!obj) {
                    missing++;
                    continue;
                }
                const sum = crypto.createHash('sha256').update(obj.body).digest('hex');
                if (r.checksum_sha256 && sum !== r.checksum_sha256) {
                    mismatches++;
                }
                else {
                    verified++;
                }
            }
            catch {
                missing++;
            }
        }
    }
    return { total: rows.rows.length, verified, missing, mismatches };
}
function migrationCheckpointKey(tenantId) {
    return `storage_migration:${tenantId}`;
}
export async function getStorageMigrationCheckpoint(ctx, tenantId) {
    const db = ctx.dbManager.get();
    const res = await db.query(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [
        migrationCheckpointKey(tenantId),
    ]);
    if (!res.rows[0]?.setting_value)
        return null;
    try {
        return JSON.parse(res.rows[0].setting_value);
    }
    catch {
        return null;
    }
}
async function saveStorageMigrationCheckpoint(ctx, tenantId, state) {
    const db = ctx.dbManager.get();
    const key = migrationCheckpointKey(tenantId);
    const val = JSON.stringify(state);
    const now = new Date().toISOString();
    const ex = await db.query(`SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [key]);
    if (ex.rows[0]) {
        await db.query(`UPDATE ${db.table('settings')} SET setting_value = ?, updated_at = ? WHERE setting_key = ?`, [val, now, key]);
    }
    else {
        await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, 'storage_migration', ?)`, [key, val, now]);
    }
}
export async function pauseCloudMigration(ctx, tenantId) {
    const cur = await getStorageMigrationCheckpoint(ctx, tenantId);
    if (!cur)
        return null;
    cur.status = 'paused';
    cur.updatedAt = new Date().toISOString();
    await saveStorageMigrationCheckpoint(ctx, tenantId, cur);
    return cur;
}
export async function cancelCloudMigration(ctx, tenantId) {
    const cur = await getStorageMigrationCheckpoint(ctx, tenantId);
    if (!cur)
        return null;
    cur.status = 'cancelled';
    cur.updatedAt = new Date().toISOString();
    await saveStorageMigrationCheckpoint(ctx, tenantId, cur);
    return cur;
}
export async function runCheckpointedCloudMigration(ctx, tenantId, opts) {
    const db = ctx.dbManager.get();
    const existing = opts?.resume ? await getStorageMigrationCheckpoint(ctx, tenantId) : null;
    if (existing && existing.status === 'cancelled') {
        return existing;
    }
    const localRows = await db.query(`SELECT file_id, storage_ref, mime_type, original_name, size_bytes FROM ${db.table('storage_files')} WHERE tenant_id = ? AND provider = 'local' ORDER BY id ASC`, [tenantId]);
    const state = existing && existing.status === 'paused'
        ? { ...existing, status: 'running', updatedAt: new Date().toISOString() }
        : {
            migrationId: `mig_${crypto.randomBytes(6).toString('hex')}`,
            status: 'running',
            total: localRows.rows.length,
            completed: 0,
            failed: 0,
            lastFileId: null,
            migratedFiles: [],
            updatedAt: new Date().toISOString(),
        };
    await saveStorageMigrationCheckpoint(ctx, tenantId, state);
    const limit = opts?.maxFilesPerStep ?? localRows.rows.length;
    const mediaRoot = path.resolve(ctx.paths.storageDir, 'media');
    let processed = 0;
    for (const row of localRows.rows) {
        if (processed >= limit) {
            state.status = 'paused';
            state.updatedAt = new Date().toISOString();
            await saveStorageMigrationCheckpoint(ctx, tenantId, state);
            return state;
        }
        const latest = await getStorageMigrationCheckpoint(ctx, tenantId);
        if (latest && (latest.status === 'paused' || latest.status === 'cancelled')) {
            return latest;
        }
        const localPath = path.resolve(mediaRoot, row.storage_ref);
        if (!localPath.startsWith(mediaRoot + path.sep) || !fs.existsSync(localPath)) {
            state.failed++;
            state.lastFileId = row.file_id;
            continue;
        }
        try {
            const buf = fs.readFileSync(localPath);
            const localSha = crypto.createHash('sha256').update(buf).digest('hex');
            const stateCfg = await getStorageState(ctx);
            if (stateCfg.activeProvider === 'local') {
                state.failed++;
                continue;
            }
            const uploaded = await uploadObjectToCloud({
                ctx,
                tenantId,
                storedRef: row.storage_ref,
                data: buf,
                contentType: row.mime_type,
            });
            const remoteObj = await downloadObjectFromCloud({
                ctx,
                tenantId,
                storageRef: uploaded.objectKey,
                provider: stateCfg.activeProvider,
                providerConfigId: stateCfg.config.configId || null,
            });
            const remoteSha = remoteObj ? crypto.createHash('sha256').update(remoteObj.body).digest('hex') : '';
            if (!remoteObj || remoteSha !== localSha) {
                state.failed++;
                continue;
            }
            await db.query(`UPDATE ${db.table('storage_files')} SET storage_ref = ?, provider = ?, provider_config_id = ?, bucket = ?, etag = ?, checksum_sha256 = ? WHERE file_id = ? AND tenant_id = ?`, [uploaded.objectKey, stateCfg.activeProvider, stateCfg.config.configId || null, uploaded.bucket, uploaded.etag, localSha, row.file_id, tenantId]);
            state.completed++;
            state.lastFileId = row.file_id;
            state.migratedFiles.push({
                fileId: row.file_id,
                originalStorageRef: row.storage_ref,
                originalProvider: 'local',
            });
            processed++;
            state.updatedAt = new Date().toISOString();
            await saveStorageMigrationCheckpoint(ctx, tenantId, state);
        }
        catch {
            state.failed++;
            state.lastFileId = row.file_id;
        }
    }
    state.status = state.failed > 0 ? 'paused' : 'completed';
    state.updatedAt = new Date().toISOString();
    await saveStorageMigrationCheckpoint(ctx, tenantId, state);
    return state;
}
export async function rollbackCloudMigration(ctx, tenantId) {
    const cp = await getStorageMigrationCheckpoint(ctx, tenantId);
    if (!cp || cp.migratedFiles.length === 0)
        return { reverted: 0 };
    const db = ctx.dbManager.get();
    const mediaRoot = path.resolve(ctx.paths.storageDir, 'media');
    let reverted = 0;
    for (const entry of cp.migratedFiles) {
        const localPath = path.resolve(mediaRoot, entry.originalStorageRef);
        if (!localPath.startsWith(mediaRoot + path.sep) || !fs.existsSync(localPath))
            continue;
        await db.query(`UPDATE ${db.table('storage_files')} SET provider = ?, provider_config_id = NULL, storage_ref = ?, bucket = NULL WHERE file_id = ? AND tenant_id = ?`, [entry.originalProvider, entry.originalStorageRef, entry.fileId, tenantId]);
        reverted++;
    }
    cp.status = 'rolled_back';
    cp.updatedAt = new Date().toISOString();
    await saveStorageMigrationCheckpoint(ctx, tenantId, cp);
    return { reverted };
}
export async function detectOrphanedStorageFiles(ctx, tenantId) {
    const db = ctx.dbManager.get();
    const rows = await db.query(`SELECT file_id, storage_ref, provider FROM ${db.table('storage_files')} WHERE tenant_id = ?`, [tenantId]);
    const mediaRoot = path.resolve(ctx.paths.storageDir, 'media');
    const tenantDir = path.join(mediaRoot, tenantId);
    const trackedBasenames = new Set(rows.rows.map((r) => path.basename(r.storage_ref)));
    const diskOrphans = [];
    if (fs.existsSync(tenantDir)) {
        for (const entry of fs.readdirSync(tenantDir)) {
            if (!trackedBasenames.has(entry) && !entry.startsWith('favicon-')) {
                diskOrphans.push(entry);
            }
        }
    }
    const missingDiskFiles = [];
    for (const r of rows.rows) {
        if (r.provider === 'local') {
            const p = path.resolve(mediaRoot, r.storage_ref);
            if (!fs.existsSync(p))
                missingDiskFiles.push(r.file_id);
        }
    }
    return { diskOrphans, missingDiskFiles };
}
