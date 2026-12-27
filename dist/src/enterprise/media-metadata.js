import { formatBytes } from '../utilities/format.js';
import { SecretsVaultService } from './crypto-vault.js';
export const DEFAULT_MEDIA_OPTIMIZATION_POLICY = {
    webpEnabled: true,
    compressionQuality: 82,
    thumbnailEnabled: true,
    maxUploadMb: 25,
    autoCleanFilenames: true,
    autoGenerateTitle: true,
    autoGenerateAltText: true,
    visionProviderEnabled: false,
    visionEndpoint: '',
    visionModel: 'gpt-4o-mini',
    visionApiKeyConfigured: false,
};
const POLICY_SETTING_KEY = 'media_optimization_policy';
const VISION_SECRET_NAME = 'media.vision.api_key';
function getVault(ctx) {
    return new SecretsVaultService(() => ctx.dbManager.get(), () => ctx.configStore.get()?.sessionSecret || 'baskethunt-vault-fallback');
}
export async function getMediaOptimizationPolicy(ctx) {
    const db = ctx.dbManager.get();
    const row = await db.query(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [POLICY_SETTING_KEY]);
    let parsed = {};
    if (row.rows[0]?.setting_value) {
        try {
            parsed = JSON.parse(row.rows[0].setting_value);
        }
        catch {
            parsed = {};
        }
    }
    const vault = getVault(ctx);
    const hasKey = Boolean(await vault.getPlaintextForService(VISION_SECRET_NAME));
    return {
        ...DEFAULT_MEDIA_OPTIMIZATION_POLICY,
        ...parsed,
        visionApiKeyConfigured: hasKey,
    };
}
export async function saveMediaOptimizationPolicy(ctx, input, actorEmail) {
    const current = await getMediaOptimizationPolicy(ctx);
    const next = {
        webpEnabled: input.webpEnabled ?? current.webpEnabled,
        compressionQuality: Math.min(95, Math.max(50, Number(input.compressionQuality ?? current.compressionQuality) || 82)),
        thumbnailEnabled: input.thumbnailEnabled ?? current.thumbnailEnabled,
        maxUploadMb: Math.min(150, Math.max(1, Number(input.maxUploadMb ?? current.maxUploadMb) || 25)),
        autoCleanFilenames: input.autoCleanFilenames ?? current.autoCleanFilenames,
        autoGenerateTitle: input.autoGenerateTitle ?? current.autoGenerateTitle,
        autoGenerateAltText: input.autoGenerateAltText ?? current.autoGenerateAltText,
        visionProviderEnabled: input.visionProviderEnabled ?? current.visionProviderEnabled,
        visionEndpoint: (input.visionEndpoint ?? current.visionEndpoint).trim().slice(0, 400),
        visionModel: (input.visionModel ?? current.visionModel).trim().slice(0, 120) || 'gpt-4o-mini',
        visionApiKeyConfigured: current.visionApiKeyConfigured,
    };
    const vault = getVault(ctx);
    if (input.clearVisionKey) {
        await vault.revoke(VISION_SECRET_NAME);
        next.visionApiKeyConfigured = false;
    }
    else if (input.visionApiKey && input.visionApiKey.trim()) {
        await vault.store({
            name: VISION_SECRET_NAME,
            value: input.visionApiKey.trim(),
            scope: 'platform',
            providerTag: 'module:media',
            actorEmail,
        });
        next.visionApiKeyConfigured = true;
    }
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    const existing = await db.query(`SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [POLICY_SETTING_KEY]);
    const serialized = JSON.stringify({ ...next, visionApiKeyConfigured: undefined });
    if (existing.rows[0]) {
        await db.query(`UPDATE ${db.table('settings')} SET setting_value = ?, setting_group = ?, updated_at = ? WHERE setting_key = ?`, [serialized, 'media_optimization', now, POLICY_SETTING_KEY]);
    }
    else {
        await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`, [POLICY_SETTING_KEY, serialized, 'media_optimization', now]);
    }
    return next;
}
export async function getMediaExtendedMeta(ctx, fileId) {
    const db = ctx.dbManager.get();
    const row = await db.query(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [`media_meta:${fileId}`]);
    if (!row.rows[0]?.setting_value)
        return {};
    try {
        return JSON.parse(row.rows[0].setting_value);
    }
    catch {
        return {};
    }
}
export async function saveMediaExtendedMeta(ctx, fileId, meta) {
    const db = ctx.dbManager.get();
    const key = `media_meta:${fileId}`;
    const now = new Date().toISOString();
    const existing = await db.query(`SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [key]);
    const serialized = JSON.stringify(meta);
    if (existing.rows[0]) {
        await db.query(`UPDATE ${db.table('settings')} SET setting_value = ?, setting_group = ?, updated_at = ? WHERE setting_key = ?`, [serialized, 'media_item_meta', now, key]);
    }
    else {
        await db.query(`INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`, [key, serialized, 'media_item_meta', now]);
    }
}
/**
 * Pure-Node binary image header parser for PNG, JPEG, GIF, WebP, and SVG.
 */
export function parseImageDimensions(buf, mime) {
    if (!buf || buf.length < 12)
        return null;
    const m = (mime || '').toLowerCase();
    // PNG: 8-byte sig + IHDR chunk (width @ 16, height @ 20, big-endian uint32)
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        const width = buf.readUInt32BE(16);
        const height = buf.readUInt32BE(20);
        if (width > 0 && height > 0)
            return { width, height };
    }
    // GIF: GIF87a / GIF89a (width @ 6, height @ 8, little-endian uint16)
    if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
        const width = buf.readUInt16LE(6);
        const height = buf.readUInt16LE(8);
        if (width > 0 && height > 0)
            return { width, height };
    }
    // WebP: RIFF....WEBP
    if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
        const chunk = buf.toString('ascii', 12, 16);
        if (chunk === 'VP8X' && buf.length >= 30) {
            const width = 1 + buf.readUIntLE(24, 3);
            const height = 1 + buf.readUIntLE(27, 3);
            return { width, height };
        }
        if (chunk === 'VP8 ' && buf.length >= 30) {
            const width = buf.readUInt16LE(26) & 0x3fff;
            const height = buf.readUInt16LE(28) & 0x3fff;
            if (width > 0 && height > 0)
                return { width, height };
        }
        if (chunk === 'VP8L' && buf.length >= 25) {
            const bits = buf.readUInt32LE(21);
            const width = (bits & 0x3fff) + 1;
            const height = ((bits >> 14) & 0x3fff) + 1;
            return { width, height };
        }
    }
    // JPEG: scan SOF0..SOF3 markers
    if (buf[0] === 0xff && buf[1] === 0xd8) {
        let offset = 2;
        while (offset + 9 < buf.length) {
            if (buf[offset] !== 0xff)
                break;
            const marker = buf[offset + 1];
            const len = buf.readUInt16BE(offset + 2);
            if (marker >= 0xc0 && marker <= 0xc3) {
                const height = buf.readUInt16BE(offset + 5);
                const width = buf.readUInt16BE(offset + 7);
                if (width > 0 && height > 0)
                    return { width, height };
                break;
            }
            if (len < 2)
                break;
            offset += 2 + len;
        }
    }
    // SVG: viewBox or width/height attributes
    if (m.includes('svg')) {
        const head = buf.toString('utf8', 0, Math.min(buf.length, 4096));
        const vb = /viewBox\s*=\s*["']\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(head);
        if (vb) {
            const width = Math.round(Number(vb[1]));
            const height = Math.round(Number(vb[2]));
            if (width > 0 && height > 0)
                return { width, height };
        }
        const wMatch = /\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(head);
        const hMatch = /\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(head);
        if (wMatch && hMatch) {
            const width = Math.round(Number(wMatch[1]));
            const height = Math.round(Number(hMatch[1]));
            if (width > 0 && height > 0)
                return { width, height };
        }
    }
    return null;
}
const GENERIC_STEM_RE = /^(img|image|photo|pic|picture|dsc|pxl|mvimg|screenshot|screen\s*shot|untitled|capture|asset|file|download|final|copy|v\d+)[_\s-]*[\d_-]*$/i;
const HEX_OR_UUID_RE = /^[a-f0-9-]{8,}$/i;
export function cleanHumanTitleFromFilename(filename) {
    const base = filename.replace(/\.[^.]+$/, '');
    const stripped = base
        // Remove UUIDs, 8+ hex hashes, and date-time stamps
        .replace(/(?:^|[\s_-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=$|[\s_.-])/gi, ' ')
        .replace(/(?:^|[\s_-])[0-9a-f]{8,}(?=$|[\s_.-])/gi, ' ')
        .replace(/(?:^|[\s_-])\d{4}[-_]\d{2}[-_]\d{2}(?:[T _-]\d{2}[-_.:]\d{2}(?:[-_.:]\d{2})?)?(?=$|[\s_.-])/g, ' ')
        .replace(/^(IMG|DSC|PXL|MVIMG|VID)[_-]+\d+/i, ' ')
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!stripped || GENERIC_STEM_RE.test(stripped) || HEX_OR_UUID_RE.test(stripped) || /^\d+$/.test(stripped)) {
        const fallback = base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Uploaded Media';
        return { title: fallback, isGeneric: true };
    }
    const titleCased = stripped
        .split(' ')
        .map((w) => (w.length > 1 ? w[0].toUpperCase() + w.slice(1) : w.toUpperCase()))
        .join(' ');
    return { title: titleCased.slice(0, 220), isGeneric: false };
}
export async function generateLayeredMediaMetadata(params) {
    const policy = await getMediaOptimizationPolicy(params.ctx);
    const dims = params.mimeType.startsWith('image/') ? parseImageDimensions(params.buffer, params.mimeType) : null;
    const cleaned = cleanHumanTitleFromFilename(params.filename);
    const title = (params.userTitle || '').trim().slice(0, 220) ||
        (policy.autoGenerateTitle ? cleaned.title : params.filename);
    const caption = (params.userCaption || '').trim().slice(0, 1000);
    const description = (params.userDescription || '').trim().slice(0, 2000);
    if (params.isDecorative) {
        return {
            title,
            altText: '',
            caption,
            meta: {
                ...(dims || {}),
                isDecorative: true,
                needsReview: false,
                metadataSource: 'decorative',
                description,
            },
        };
    }
    const explicitAlt = (params.userAltText || '').trim().slice(0, 240);
    if (explicitAlt) {
        return {
            title,
            altText: explicitAlt,
            caption,
            meta: {
                ...(dims || {}),
                isDecorative: false,
                needsReview: false,
                metadataSource: 'manual',
                description,
            },
        };
    }
    // Layer 3: Optional configurable Vision AI provider (only when explicitly enabled & configured)
    if (policy.autoGenerateAltText &&
        policy.visionProviderEnabled &&
        policy.visionEndpoint &&
        params.mimeType.startsWith('image/') &&
        params.mimeType !== 'image/svg+xml') {
        const vault = getVault(params.ctx);
        const apiKey = await vault.getPlaintextForService(VISION_SECRET_NAME);
        if (apiKey) {
            try {
                const b64 = params.buffer.toString('base64');
                const res = await fetch(policy.visionEndpoint, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Authorization: `Bearer ${apiKey}`,
                    },
                    body: JSON.stringify({
                        model: policy.visionModel || 'gpt-4o-mini',
                        max_tokens: 80,
                        messages: [
                            {
                                role: 'user',
                                content: [
                                    {
                                        type: 'text',
                                        text: 'Write a concise, natural HTML alt text (max 18 words) describing this image for accessibility. Do not start with "Image of" or stuff keywords.',
                                    },
                                    {
                                        type: 'image_url',
                                        image_url: { url: `data:${params.mimeType};base64,${b64}` },
                                    },
                                ],
                            },
                        ],
                    }),
                    signal: AbortSignal.timeout(5000),
                });
                if (res.ok) {
                    const data = (await res.json());
                    const aiAlt = (data.choices?.[0]?.message?.content || '').trim().slice(0, 240);
                    if (aiAlt) {
                        return {
                            title,
                            altText: aiAlt,
                            caption,
                            meta: {
                                ...(dims || {}),
                                isDecorative: false,
                                needsReview: false,
                                metadataSource: 'vision_ai',
                                description,
                            },
                        };
                    }
                }
            }
            catch {
                // Graceful fallback to local/contextual layer
            }
        }
    }
    // Layer 2 & 4: Contextual or descriptive filename fallback; flag generic images for review instead of inventing descriptions
    if (policy.autoGenerateAltText && params.mimeType.startsWith('image/')) {
        if (caption && caption.length >= 6) {
            return {
                title,
                altText: caption.slice(0, 240),
                caption,
                meta: {
                    ...(dims || {}),
                    isDecorative: false,
                    needsReview: false,
                    metadataSource: 'contextual',
                    description,
                },
            };
        }
        if (!cleaned.isGeneric && cleaned.title.split(' ').length >= 2) {
            return {
                title,
                altText: cleaned.title.slice(0, 240),
                caption,
                meta: {
                    ...(dims || {}),
                    isDecorative: false,
                    needsReview: false,
                    metadataSource: 'contextual',
                    description,
                },
            };
        }
        // Cannot reliably infer alt text — flag for review rather than fabricating description
        return {
            title,
            altText: '',
            caption,
            meta: {
                ...(dims || {}),
                isDecorative: false,
                needsReview: true,
                metadataSource: 'needs_review',
                description,
            },
        };
    }
    return {
        title,
        altText: '',
        caption,
        meta: {
            ...(dims || {}),
            isDecorative: false,
            needsReview: false,
            metadataSource: 'contextual',
            description,
        },
    };
}
export function formatDimensions(meta) {
    if (meta.width && meta.height) {
        return `${meta.width} × ${meta.height}`;
    }
    return null;
}
void formatBytes;
