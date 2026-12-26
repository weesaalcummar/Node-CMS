import crypto from 'node:crypto';
export function signWebhookPayload(secret, timestamp, bodyJson) {
    return crypto
        .createHmac('sha256', secret)
        .update(`${timestamp}.${bodyJson}`, 'utf8')
        .digest('hex');
}
export function verifyWebhookSignature(secret, timestamp, bodyJson, signature, maxSkewSeconds = 300) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts))
        return false;
    if (Math.abs(Math.floor(Date.now() / 1000) - ts) > maxSkewSeconds)
        return false;
    const expected = signWebhookPayload(secret, timestamp, bodyJson);
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    if (a.length !== b.length)
        return false;
    return crypto.timingSafeEqual(a, b);
}
export function isSafeWebhookTargetUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        return { ok: false, reason: 'Webhook URL must be a valid absolute URL.' };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, reason: 'Webhook URL must use http:// or https://.' };
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '0.0.0.0' ||
        host === '::1' ||
        host === '169.254.169.254' ||
        host.endsWith('.local') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) {
        return { ok: false, reason: 'Webhook target cannot point to loopback, private, or link-local metadata addresses.' };
    }
    return { ok: true };
}
export class WebhookService {
    getDb;
    vault;
    constructor(getDb, vault) {
        this.getDb = getDb;
        this.vault = vault;
    }
    async recordAndDispatch(params) {
        const db = this.getDb();
        const res = await db.query(`SELECT webhook_id, tenant_id, target_url, secret_id, status
         FROM ${db.table('webhooks')}
        WHERE webhook_id = ? AND tenant_id = ?
        LIMIT 1`, [params.webhookId, params.tenantId]);
        const hook = res.rows[0];
        if (!hook)
            throw new Error('Webhook subscription not found for this tenant.');
        const signingSecret = (await this.vault.getPlaintextForService(hook.secret_id)) || 'revoked';
        const timestamp = String(Math.floor(Date.now() / 1000));
        const bodyJson = JSON.stringify({
            event: params.eventName,
            tenantId: params.tenantId,
            timestamp,
            data: params.payload,
        });
        const signature = signWebhookPayload(signingSecret, timestamp, bodyJson);
        const deliveryId = `whd_${crypto.randomBytes(10).toString('hex')}`;
        const now = new Date().toISOString();
        let status = 'queued';
        let httpStatus = null;
        let errorMessage = null;
        if (params.simulateOnly) {
            status = 'signed_ready';
            httpStatus = 200;
        }
        else {
            const check = isSafeWebhookTargetUrl(hook.target_url);
            if (!check.ok) {
                status = 'blocked';
                errorMessage = check.reason || 'Blocked target URL';
            }
            else {
                try {
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), 5000);
                    const resp = await fetch(hook.target_url, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-BasketHunt-Event': params.eventName,
                            'X-BasketHunt-Timestamp': timestamp,
                            'X-BasketHunt-Signature': `sha256=${signature}`,
                        },
                        body: bodyJson,
                        signal: controller.signal,
                    });
                    clearTimeout(timer);
                    httpStatus = resp.status;
                    status = resp.ok ? 'delivered' : 'failed';
                    if (!resp.ok)
                        errorMessage = `Remote responded with HTTP ${resp.status}`;
                }
                catch (err) {
                    status = 'failed';
                    errorMessage = err instanceof Error ? err.message : 'Delivery network failure';
                }
            }
        }
        await db.query(`INSERT INTO ${db.table('webhook_deliveries')}
        (delivery_id, webhook_id, tenant_id, event_name, payload_json, status, http_status, attempts, error_message, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`, [deliveryId, hook.webhook_id, hook.tenant_id, params.eventName, bodyJson, status, httpStatus, errorMessage, now]);
        return { deliveryId, status, httpStatus, signature, timestamp };
    }
}
