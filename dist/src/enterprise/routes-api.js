import crypto from 'node:crypto';
import { DEFAULT_APP_ID } from './bootstrap.js';
import { resolveActiveTenant } from './enterprise-context.js';
import { probeFullHealth } from '../core/health-service.js';
import { getClientIp, verifyCsrfToken } from '../middleware/security.js';
import { executeGovernedPluginOperation } from './plugin-sdk.js';
import { enqueueCommMessage, handleCommDeliveryWebhook } from './comm-email-service.js';
import { reconcileTenantStorage, signStorageDownloadToken } from './s3-storage-service.js';
import { hasPermission } from './rbac-service.js';
async function authenticateApiCaller(req, reply, ctx, missingAuthMessage = 'Authentication required.') {
    const auth = String(req.headers.authorization || '');
    const clientIp = getClientIp(req);
    if (auth.startsWith('Bearer ')) {
        const rawKey = auth.slice(7).trim();
        if (!rawKey) {
            void reply.code(401).send({ error: missingAuthMessage });
            return null;
        }
        const keyHash = crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
        const db = ctx.dbManager.get();
        const res = await db.query(`SELECT k.key_id, k.tenant_id, k.name, k.scopes_json, k.status, k.last_used_at, t.status AS tenant_status
         FROM ${db.table('api_keys')} k
         JOIN ${db.table('tenants')} t ON t.tenant_id = k.tenant_id
        WHERE k.key_hash = ? LIMIT 1`, [keyHash]);
        const row = res.rows[0];
        if (!row || row.status !== 'active' || row.tenant_status !== 'active') {
            void reply.code(401).send({ error: missingAuthMessage });
            return null;
        }
        const ipEval = await ctx.ipPolicy.evaluate(row.tenant_id, DEFAULT_APP_ID, clientIp);
        if (!ipEval.allowed) {
            await ctx.audit.log({
                eventType: 'ip_policy.blocked',
                tenantId: row.tenant_id,
                actorEmail: `api_key:${row.name}`,
                ipAddress: clientIp,
                summary: `Blocked API key request ${req.method} ${req.url} from IP ${clientIp}: ${ipEval.reason}`,
            });
            void reply.code(403).send({
                error: `IP Address Not Allowed: ${ipEval.reason}`,
                code: 'IP_ADDRESS_NOT_ALLOWED',
                clientIp,
            });
            return null;
        }
        let scopes = [];
        try {
            const parsed = JSON.parse(row.scopes_json || '[]');
            if (Array.isArray(parsed))
                scopes = parsed.map((s) => String(s));
        }
        catch {
            scopes = [];
        }
        // Throttle api_keys.last_used_at writes to max 1/minute per key (DB-17)
        const lastUsedMs = row.last_used_at ? Date.parse(String(row.last_used_at)) : 0;
        if (!Number.isFinite(lastUsedMs) || Date.now() - lastUsedMs >= 60_000) {
            await db.query(`UPDATE ${db.table('api_keys')} SET last_used_at = ? WHERE key_id = ?`, [
                new Date().toISOString(),
                row.key_id,
            ]);
        }
        return { ok: true, tenantId: row.tenant_id, actor: `api_key:${row.name}`, authType: 'api_key', scopes };
    }
    if (req.cmsSession) {
        const t = await resolveActiveTenant(req, ctx);
        if (t.activeTenant.status !== 'active' && req.cmsSession.role !== 'super_admin') {
            void reply.code(401).send({ error: missingAuthMessage });
            return null;
        }
        if (req.cmsSession.role !== 'super_admin') {
            const ipEval = await ctx.ipPolicy.evaluate(t.activeTenant.tenant_id, DEFAULT_APP_ID, clientIp);
            if (!ipEval.allowed) {
                await ctx.audit.log({
                    eventType: 'ip_policy.blocked',
                    tenantId: t.activeTenant.tenant_id,
                    actorEmail: req.cmsSession.email,
                    ipAddress: clientIp,
                    summary: `Blocked session API request ${req.method} ${req.url} from IP ${clientIp}: ${ipEval.reason}`,
                });
                void reply.code(403).send({
                    error: `IP Address Not Allowed: ${ipEval.reason}`,
                    code: 'IP_ADDRESS_NOT_ALLOWED',
                    clientIp,
                });
                return null;
            }
        }
        return {
            ok: true,
            tenantId: t.activeTenant.tenant_id,
            actor: req.cmsSession.email,
            authType: 'session',
            adminId: req.cmsSession.adminId,
            role: req.cmsSession.role,
        };
    }
    void reply.code(401).send({ error: missingAuthMessage });
    return null;
}
async function callerCanAccess(ctx, caller, permissionCode) {
    if (caller.authType === 'api_key') {
        const scopes = caller.scopes || [];
        return scopes.includes('platform:super:all') || scopes.includes(permissionCode);
    }
    if (typeof caller.adminId === 'number' && caller.role) {
        return hasPermission(ctx, caller.adminId, caller.role, permissionCode, caller.tenantId);
    }
    return false;
}
/**
 * Versioned Universal REST API (/api/v1/*) per PDF Section 17.
 * Strictly tenant-scoped, RBAC-enforced, IP/VPN-enforced, calls shared CMS services.
 */
export function registerApiRoutes(app, ctx) {
    app.get('/api/v1/health', async (_req, reply) => {
        const report = await probeFullHealth(ctx);
        return reply.code(report.httpStatus).send(report);
    });
    app.get('/api/v1/tenant', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx, 'Authentication required (Bearer API key or active session).');
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
        }
        const db = ctx.dbManager.get();
        const res = await db.query(`SELECT tenant_id, name, slug, status, is_primary, created_at FROM ${db.table('tenants')} WHERE tenant_id = ? LIMIT 1`, [caller.tenantId]);
        return reply.send({ ok: true, data: res.rows[0] || null });
    });
    app.get('/api/v1/application', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
        }
        const db = ctx.dbManager.get();
        const res = await db.query(`SELECT app_id, slug, name, description, theme_slug, status
         FROM ${db.table('applications')}
        WHERE app_id = 'app_central_cms' LIMIT 1`);
        return reply.send({ ok: true, tenantId: caller.tenantId, data: res.rows[0] || null });
    });
    app.get('/api/v1/applications', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
        }
        const db = ctx.dbManager.get();
        const res = await db.query(`SELECT app_id, slug, name, description, theme_slug, status
         FROM ${db.table('applications')}
        WHERE app_id = 'app_central_cms' LIMIT 1`);
        return reply.send({ ok: true, tenantId: caller.tenantId, data: res.rows });
    });
    app.get('/api/v1/search', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
        }
        const q = String(req.query.q || '').trim();
        const db = ctx.dbManager.get();
        const params = [caller.tenantId];
        let sql = `SELECT entry_id, resource_type, resource_id, title, body_text, visibility FROM ${db.table('search_index_entries')} WHERE tenant_id = ?`;
        if (q) {
            sql += ` AND (title LIKE ? OR body_text LIKE ?)`;
            params.push(`%${q}%`, `%${q}%`);
        }
        sql += ` ORDER BY id DESC LIMIT 25`;
        const res = await db.query(sql, params);
        return reply.send({ ok: true, tenantId: caller.tenantId, query: q, data: res.rows });
    });
    app.get('/api/v1/files', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
        }
        const items = await ctx.media.listTenantMedia({ tenantId: caller.tenantId, limit: 50 });
        return reply.send({
            ok: true,
            tenantId: caller.tenantId,
            data: items.map((i) => ({
                file_id: i.file_id,
                original_name: i.original_name,
                title: i.title,
                mime_type: i.mime_type,
                size_bytes: i.size_bytes,
                checksum_sha256: i.checksum_sha256,
                visibility: i.visibility,
                category: i.category,
                provider: i.provider,
                delivery_url: i.deliveryUrl,
                preview_url: i.previewUrl,
                created_at: i.created_at,
            })),
        });
    });
    // Central Media Management REST API (WordPress-style central media pipeline)
    app.get('/api/v1/media', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden: missing tenant:app:read permission.' });
        }
        const query = req.query;
        const [items, stats] = await Promise.all([
            ctx.media.listTenantMedia({
                tenantId: caller.tenantId,
                type: query.type,
                source: query.source,
                q: query.q,
                limit: query.limit ? Number(query.limit) : 50,
            }),
            ctx.media.getTenantMediaStats(caller.tenantId),
        ]);
        return reply.send({ ok: true, tenantId: caller.tenantId, stats, data: items });
    });
    app.post('/api/v1/media/upload', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        if (caller.authType === 'session' && req.cmsSession) {
            const hdr = req.headers['x-csrf-token'];
            if (!verifyCsrfToken(req.cmsSession.csrfToken, typeof hdr === 'string' ? hdr : undefined)) {
                return reply.code(403).send({ error: 'Invalid security token (CSRF).' });
            }
        }
        const part = await req.file({ limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
        if (!part) {
            return reply.code(400).send({ error: 'Multipart file upload required.' });
        }
        const buf = await part.toBuffer();
        const fields = part.fields;
        const visibility = fields?.visibility?.value === 'public' ? 'public' : 'private';
        const title = fields?.title?.value ? String(fields.title.value) : undefined;
        const altText = fields?.alt_text?.value ? String(fields.alt_text.value) : undefined;
        const caption = fields?.caption?.value ? String(fields.caption.value) : undefined;
        try {
            const item = await ctx.media.uploadMedia({
                tenantId: caller.tenantId,
                ownerEmail: caller.actor,
                originalName: part.filename || 'upload.bin',
                mimeType: part.mimetype || 'application/octet-stream',
                buffer: buf,
                visibility,
                sourceContext: 'api',
                title,
                altText,
                caption,
            });
            return reply.code(201).send({ ok: true, tenantId: caller.tenantId, data: item });
        }
        catch (err) {
            return reply.code(400).send({ error: err instanceof Error ? err.message : 'Media upload rejected.' });
        }
    });
    app.get('/api/v1/media/:fileId', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        const { fileId } = req.params;
        const query = req.query;
        const item = await ctx.media.getMediaItem(fileId, caller.tenantId);
        if (!item)
            return reply.code(404).send({ error: 'Media item not found in tenant scope.' });
        if (query.download === '1') {
            const content = await ctx.media.readMediaBytes(item);
            if (!content)
                return reply.code(404).send({ error: 'Media bytes unavailable.' });
            reply.header('X-Content-Type-Options', 'nosniff');
            reply.header('Content-Disposition', `attachment; filename="${item.original_name.replace(/["\r\n\\]/g, '_')}"`);
            return reply.type(content.mimeType || 'application/octet-stream').send(content.buffer);
        }
        return reply.send({ ok: true, tenantId: caller.tenantId, data: item });
    });
    app.patch('/api/v1/media/:fileId', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        if (caller.authType === 'session' && req.cmsSession) {
            const hdr = req.headers['x-csrf-token'];
            if (!verifyCsrfToken(req.cmsSession.csrfToken, typeof hdr === 'string' ? hdr : undefined)) {
                return reply.code(403).send({ error: 'Invalid security token (CSRF).' });
            }
        }
        const { fileId } = req.params;
        const body = (req.body || {});
        const updated = await ctx.media.updateMediaMetadata({
            fileId,
            tenantId: caller.tenantId,
            title: body.title,
            altText: body.alt_text,
            caption: body.caption,
            visibility: body.visibility === 'public' ? 'public' : body.visibility === 'private' ? 'private' : undefined,
        });
        if (!updated)
            return reply.code(404).send({ error: 'Media item not found in tenant scope.' });
        return reply.send({ ok: true, tenantId: caller.tenantId, data: updated });
    });
    app.delete('/api/v1/media/:fileId', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        if (caller.authType === 'session' && req.cmsSession) {
            const hdr = req.headers['x-csrf-token'];
            if (!verifyCsrfToken(req.cmsSession.csrfToken, typeof hdr === 'string' ? hdr : undefined)) {
                return reply.code(403).send({ error: 'Invalid security token (CSRF).' });
            }
        }
        const { fileId } = req.params;
        const del = await ctx.media.deleteMediaItem({ fileId, tenantId: caller.tenantId });
        if (!del.deleted)
            return reply.code(404).send({ error: 'Media item not found in tenant scope.' });
        return reply.send({ ok: true, deleted: fileId });
    });
    app.post('/api/v1/analytics/events', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (caller.authType === 'api_key') {
            const scopes = caller.scopes || [];
            if (!scopes.includes('platform:super:all') && !scopes.includes('analytics:write') && !scopes.includes('tenant:app:read')) {
                return reply.code(403).send({ error: 'Forbidden: API key lacks analytics:write scope.' });
            }
        }
        else if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        const body = (req.body || {});
        const eventName = String(body.event_name || '').trim();
        if (!eventName || !/^[a-z0-9_.-]{2,64}$/i.test(eventName)) {
            return reply.code(400).send({ error: 'Provide a valid event_name (e.g., product_viewed, feature_used).' });
        }
        const eventId = `evt_${crypto.randomBytes(8).toString('hex')}`;
        const db = ctx.dbManager.get();
        await db.query(`INSERT INTO ${db.table('analytics_events')} (event_id, event_name, tenant_id, app_id, actor_ref, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`, [eventId, eventName, caller.tenantId, String(body.app_id || 'app_central_cms'), caller.actor, JSON.stringify(body.payload || {}), new Date().toISOString()]);
        return reply.code(201).send({ ok: true, eventId, tenantId: caller.tenantId });
    });
    app.get('/api/v1/modules', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        const db = ctx.dbManager.get();
        const res = await db.query(`SELECT module_key, module_number, name, contract_version, active_provider, local_status, central_status, health_status, removal_unlocked
         FROM ${db.table('detachable_modules')}
        ORDER BY module_number ASC`);
        return reply.send({ ok: true, data: res.rows });
    });
    // Governed Plugin SDK Gateway (PDF Section 17 & 18)
    app.get('/api/v1/plugins/:pluginId/:operation', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx, 'Authentication required (Bearer API key or active session).');
        if (!caller)
            return;
        const { pluginId, operation } = req.params;
        const outcome = await executeGovernedPluginOperation(ctx, {
            pluginId,
            operationSegment: operation,
            method: 'GET',
            caller,
            idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
        });
        if (!outcome.ok) {
            return reply.code(outcome.statusCode).send({ ok: false, error: outcome.error });
        }
        return reply.code(outcome.statusCode).send(outcome.body);
    });
    app.post('/api/v1/plugins/:pluginId/:operation', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx, 'Authentication required (Bearer API key or active session).');
        if (!caller)
            return;
        const { pluginId, operation } = req.params;
        const outcome = await executeGovernedPluginOperation(ctx, {
            pluginId,
            operationSegment: operation,
            method: 'POST',
            caller,
            payload: (req.body || {}),
            idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
        });
        if (!outcome.ok) {
            return reply.code(outcome.statusCode).send({ ok: false, error: outcome.error });
        }
        return reply.code(outcome.statusCode).send(outcome.body);
    });
    // Scoped Communication API (v1.1.5) — routes all channels including email through persistent outbox
    app.post('/api/v1/communication/send', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:write'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        const body = (req.body || {});
        const channel = String(body.channel || '').toLowerCase();
        const recipient = String(body.recipient || '').trim();
        const subject = String(body.subject || 'BasketHunt CMS Notification').trim();
        const messageBody = String(body.body || '').trim();
        if (!['email', 'sms', 'whatsapp', 'voice'].includes(channel) || !recipient || !messageBody) {
            return reply.code(400).send({ error: 'channel (email|sms|whatsapp|voice), recipient, and body are required.' });
        }
        const idem = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : body.idempotency_key;
        try {
            const res = await enqueueCommMessage(ctx, {
                tenantId: caller.tenantId,
                channelKey: channel,
                recipient,
                subject,
                body: messageBody,
                idempotencyKey: idem,
            });
            return reply.code(res.status === 'suppressed' ? 200 : 202).send({ ok: true, tenantId: caller.tenantId, ...res });
        }
        catch (err) {
            return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : 'Outbox enqueue failed.' });
        }
    });
    // Scoped Storage Signed Download & Reconciliation APIs (v1.1.5)
    app.post('/api/v1/storage/signed-url', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        const body = (req.body || {});
        const fileId = String(body.file_id || '').trim();
        const ttl = Number(body.ttl_seconds || 300);
        const item = await ctx.media.getMediaItem(fileId, caller.tenantId);
        if (!item)
            return reply.code(404).send({ error: 'Media item not found in tenant.' });
        const token = signStorageDownloadToken(ctx, fileId, caller.tenantId, ttl);
        return reply.send({
            ok: true,
            fileId,
            tenantId: caller.tenantId,
            signedUrl: `/media/signed/${encodeURIComponent(fileId)}?token=${encodeURIComponent(token)}`,
            expiresInSeconds: Math.min(3600, Math.max(30, ttl)),
        });
    });
    app.post('/api/v1/storage/reconcile', async (req, reply) => {
        const caller = await authenticateApiCaller(req, reply, ctx);
        if (!caller)
            return;
        if (!(await callerCanAccess(ctx, caller, 'tenant:app:read'))) {
            return reply.code(403).send({ error: 'Forbidden.' });
        }
        const report = await reconcileTenantStorage(ctx, caller.tenantId);
        return reply.send({ ok: true, tenantId: caller.tenantId, ...report });
    });
    app.post('/api/v1/communication/webhook/:provider', async (req, reply) => {
        const { provider } = req.params;
        const sig = String(req.headers['x-comm-signature'] || '');
        const ts = String(req.headers['x-comm-timestamp'] || '');
        const db = ctx.dbManager.get();
        const secretRow = await db.query(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = 'comm_webhook_secret_id' LIMIT 1`);
        const secretId = secretRow.rows[0]?.setting_value || '';
        const webhookSecret = secretId ? await ctx.vault.getPlaintextForService(secretId).catch(() => null) : null;
        const secret = webhookSecret || process.env.BH_COMM_WEBHOOK_SECRET || '';
        if (!secret) {
            return reply.code(503).send({ error: 'Communication webhook secret is not configured.' });
        }
        try {
            const rawBody = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
            const out = await handleCommDeliveryWebhook(ctx, {
                provider,
                rawBody,
                signatureHex: sig,
                timestampSec: ts,
                secret,
            });
            return reply.send(out);
        }
        catch (err) {
            return reply.code(401).send({ error: err instanceof Error ? err.message : 'Webhook rejected.' });
        }
    });
}
