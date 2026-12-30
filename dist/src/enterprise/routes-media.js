import { PRODUCT_NAME } from '../core/constants.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { getClientIp, verifyCsrfToken } from '../middleware/security.js';
import { DEFAULT_APP_ID } from './bootstrap.js';
import { assertTenantAccess, buildEnterpriseViewData, invalidateBrandingCache, requireSuperAdmin, } from './enterprise-context.js';
import { BRANDING_SLOT_MAP, isInlinePreviewSafeMime, validateBrandingImageBuffer, } from './media-service.js';
import { isValidVariantKey, optimizeMediaItem, readOrGenerateVariant, regenerateMissingVariants, } from './image-optimizer.js';
import { convertAndStoreFaviconVariants } from './favicon-service.js';
import { verifyStorageDownloadToken } from './s3-storage-service.js';
import { getStorageState } from './s3-storage-service.js';
function extractFieldValue(fields, key) {
    if (!fields || !(key in fields))
        return '';
    const entry = fields[key];
    if (Array.isArray(entry)) {
        const first = entry[0];
        return first && typeof first === 'object' && 'value' in first ? String(first.value ?? '') : '';
    }
    if (entry && typeof entry === 'object' && 'value' in entry) {
        return String(entry.value ?? '');
    }
    return '';
}
function safeMediaRedirect(candidate, fallback) {
    if (candidate &&
        ['/media', '/super-admin/design', '/admin/branding', '/super-admin/modules/media', '/super-admin/modules/storage'].includes(candidate)) {
        return candidate;
    }
    return fallback;
}
async function renderMediaLibraryPage(req, reply, ctx, panelMode) {
    if (!requireAuth(req, reply, ctx))
        return;
    if (panelMode === 'super_admin' && !requireSuperAdmin(req, reply))
        return;
    const session = req.cmsSession;
    const enterprise = await buildEnterpriseViewData(req, ctx, panelMode);
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
        return reply.code(403).view('errors/error.njk', {
            title: 'Access Denied',
            statusCode: 403,
            message: 'You are not authorized to access media for this tenant.',
        });
    }
    if (panelMode === 'tenant_admin' && session.role !== 'super_admin') {
        const ipEval = await ctx.ipPolicy.evaluate(tenantId, DEFAULT_APP_ID, getClientIp(req));
        if (!ipEval.allowed) {
            return reply.code(403).view('errors/error.njk', {
                title: 'Access Restricted',
                statusCode: 403,
                message: 'Access to this protected application resource is restricted by IP security policy.',
            });
        }
    }
    const query = req.query;
    const typeFilter = ['all', 'image', 'video', 'document', 'archive', 'other'].includes(String(query.type || ''))
        ? String(query.type)
        : 'all';
    const sourceFilter = ['all', 'library', 'branding', 'avatar', 'storage', 'api'].includes(String(query.source || ''))
        ? String(query.source)
        : 'all';
    const providerFilter = ['all', 'cloud', 'local'].includes(String(query.provider || ''))
        ? String(query.provider)
        : 'all';
    const searchQuery = String(query.q || '').trim();
    const viewMode = query.view === 'list' ? 'list' : 'grid';
    const [items, stats, storageState] = await Promise.all([
        ctx.media.listTenantMedia({
            tenantId,
            type: typeFilter,
            source: sourceFilter,
            provider: providerFilter,
            q: searchQuery,
            limit: 120,
        }),
        ctx.media.getTenantMediaStats(tenantId),
        getStorageState(ctx),
    ]);
    const selectedId = String(query.selected || query.item || '').trim();
    const selectedItem = (selectedId ? items.find((i) => i.file_id === selectedId) || (await ctx.media.getMediaItem(selectedId, tenantId)) : null) ||
        null;
    const selectedIdx = selectedItem ? items.findIndex((i) => i.file_id === selectedItem.file_id) : -1;
    const prevItemId = selectedIdx > 0 ? items[selectedIdx - 1]?.file_id || null : null;
    const nextItemId = selectedIdx >= 0 && selectedIdx < items.length - 1 ? items[selectedIdx + 1]?.file_id || null : null;
    const statusMessages = {
        uploaded: 'Media uploaded and cataloged in Media Library.',
        updated: 'Media metadata and visibility updated.',
        regenerated: 'Media metadata regenerated cleanly.',
        reoptimized: 'Image variants re-optimized cleanly.',
        batch_reoptimized: 'Background optimization completed for existing images.',
        deleted: 'Media item permanently deleted from Media Library.',
        branding_updated: 'Media asset assigned to tenant branding slot.',
    };
    const mediaBasePath = panelMode === 'tenant_admin' ? '/admin/media' : '/super-admin/media';
    return reply.view('media/index.njk', {
        title: `Media Library · ${panelMode === 'tenant_admin' ? 'Application Admin' : PRODUCT_NAME}`,
        activeNav: panelMode === 'tenant_admin' ? 'tenant-media' : 'media-library',
        session,
        ...enterprise,
        items,
        stats,
        storageState,
        selectedItem,
        selectedIndex: selectedIdx >= 0 ? selectedIdx + 1 : 0,
        prevItemId,
        nextItemId,
        viewMode,
        filters: {
            type: typeFilter,
            source: sourceFilter,
            provider: providerFilter,
            q: searchQuery,
        },
        mediaBasePath,
        brandingRedirect: panelMode === 'tenant_admin' ? '/admin/branding' : '/super-admin/design',
        notice: query.msg || (query.status ? statusMessages[query.status] || 'Media operation completed.' : null),
        error: query.error || null,
    });
}
async function handleMediaUpload(req, reply, ctx, panelMode) {
    if (!requireAuth(req, reply, ctx))
        return;
    if (panelMode === 'super_admin' && !requireSuperAdmin(req, reply))
        return;
    const session = req.cmsSession;
    const mediaBasePath = panelMode === 'tenant_admin' ? '/admin/media' : '/super-admin/media';
    const query = req.query;
    const headerCsrf = req.headers['x-csrf-token'];
    const candidateCsrf = typeof headerCsrf === 'string' ? headerCsrf : query._csrf;
    if (!verifyCsrfToken(session.csrfToken, candidateCsrf)) {
        return reply.redirect(`${mediaBasePath}?error=` + encodeURIComponent('Invalid security token (CSRF).'));
    }
    const enterprise = await buildEnterpriseViewData(req, ctx, panelMode);
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
        return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    const part = await req.file({ limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
    if (!part) {
        return reply.redirect(`${mediaBasePath}?error=` + encodeURIComponent('Select a file to upload to the Media Library.'));
    }
    const fields = part.fields;
    const title = extractFieldValue(fields, 'title');
    const altText = extractFieldValue(fields, 'alt_text');
    const caption = extractFieldValue(fields, 'caption');
    const visibility = extractFieldValue(fields, 'visibility') === 'public' ? 'public' : 'private';
    const buf = await part.toBuffer();
    try {
        const item = await ctx.media.uploadMedia({
            tenantId,
            appId: DEFAULT_APP_ID,
            ownerEmail: session.email,
            originalName: part.filename || 'media.bin',
            mimeType: part.mimetype || 'application/octet-stream',
            buffer: buf,
            visibility,
            sourceContext: 'library',
            title,
            altText,
            caption,
        });
        await ctx.audit.log({
            eventType: 'media.uploaded',
            tenantId,
            actorEmail: session.email,
            ipAddress: getClientIp(req),
            summary: `Uploaded "${item.original_name}" (${item.sizeFormatted}) via Media Library [${item.provider}]`,
        });
        return reply.redirect(`${mediaBasePath}?status=uploaded&selected=${encodeURIComponent(item.file_id)}`);
    }
    catch (err) {
        return reply.redirect(`${mediaBasePath}?error=` + encodeURIComponent(err instanceof Error ? err.message : 'Media upload failed.'));
    }
}
function sanitizeMediaItemForModal(item) {
    return {
        file_id: item.file_id,
        original_name: item.original_name,
        title: item.title,
        alt_text: item.alt_text,
        caption: item.caption,
        description: item.description || '',
        isDecorative: Boolean(item.isDecorative),
        needsReview: Boolean(item.needsReview),
        visibility: item.visibility,
        mime_type: item.mime_type,
        size_bytes: item.size_bytes,
        sizeFormatted: item.sizeFormatted,
        dimensionsText: item.dimensionsText || null,
        provider: item.provider,
        owner_email: item.owner_email,
        created_at: item.created_at,
        processing_status: item.processing_status || null,
        checksum_sha256: item.checksum_sha256,
        isImage: item.isImage,
        isVideo: item.isVideo,
        isAudio: item.isAudio,
        isPdf: item.isPdf,
        previewUrl: item.previewUrl,
        thumbnailUrl: item.thumbnailUrl,
        thumb150Url: item.thumb150Url,
        med640Url: item.med640Url,
        lg1280Url: item.lg1280Url,
        deliveryUrl: item.deliveryUrl,
        publicUrl: item.publicUrl,
        optimizationStatus: item.optimizationStatus,
        optimizedSizeFormatted: item.optimizedSizeFormatted,
        savingsPercent: item.savingsPercent,
        previewVariantKey: item.previewVariantKey,
        previewVariantLabel: item.previewVariantLabel,
        previewVariantSizeFormatted: item.previewVariantSizeFormatted,
        previewSavingsPercent: item.previewSavingsPercent,
        totalVariantsFormatted: item.totalVariantsFormatted,
        totalStorageFormatted: item.totalStorageFormatted,
        variantDetails: item.variantDetails,
    };
}
async function handleMediaMetadataUpdate(req, reply, ctx, panelMode) {
    if (!requireAuth(req, reply, ctx))
        return;
    if (panelMode === 'super_admin' && !requireSuperAdmin(req, reply))
        return;
    const session = req.cmsSession;
    requireValidCsrf(req, session.csrfToken);
    const { fileId } = req.params;
    const mediaBasePath = panelMode === 'tenant_admin' ? '/admin/media' : '/super-admin/media';
    const enterprise = await buildEnterpriseViewData(req, ctx, panelMode);
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
        return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    const body = (req.body || {});
    const updated = await ctx.media.updateMediaMetadata({
        fileId,
        tenantId,
        title: body.title,
        altText: body.alt_text,
        caption: body.caption,
        description: body.description,
        isDecorative: body.is_decorative === 'on' || body.is_decorative === 'true' || body.is_decorative === '1',
        visibility: body.visibility === 'public' ? 'public' : 'private',
    });
    const wantsJson = String(req.headers.accept || '').includes('application/json');
    if (!updated) {
        if (wantsJson)
            return reply.code(404).send({ ok: false, error: 'Media item not found in active tenant.' });
        return reply.redirect(`${mediaBasePath}?error=` + encodeURIComponent('Media item not found in active tenant.'));
    }
    await ctx.audit.log({
        eventType: 'media.metadata_updated',
        tenantId,
        actorEmail: session.email,
        ipAddress: getClientIp(req),
        summary: `Updated Media metadata for ${updated.original_name} (visibility: ${updated.visibility})`,
    });
    if (wantsJson) {
        return reply.send({ ok: true, item: sanitizeMediaItemForModal(updated) });
    }
    return reply.redirect(`${mediaBasePath}?status=updated&selected=${encodeURIComponent(updated.file_id)}`);
}
async function handleMediaMetadataRegenerate(req, reply, ctx, panelMode) {
    if (!requireAuth(req, reply, ctx))
        return;
    if (panelMode === 'super_admin' && !requireSuperAdmin(req, reply))
        return;
    const session = req.cmsSession;
    requireValidCsrf(req, session.csrfToken);
    const { fileId } = req.params;
    const mediaBasePath = panelMode === 'tenant_admin' ? '/admin/media' : '/super-admin/media';
    const enterprise = await buildEnterpriseViewData(req, ctx, panelMode);
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
        return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    const updated = await ctx.media.regenerateMediaMetadata(fileId, tenantId);
    if (!updated) {
        return reply.redirect(`${mediaBasePath}?error=` + encodeURIComponent('Media item not found in active tenant.'));
    }
    await ctx.audit.log({
        eventType: 'media.metadata_regenerated',
        tenantId,
        actorEmail: session.email,
        ipAddress: getClientIp(req),
        summary: `Regenerated Media metadata for ${updated.original_name}`,
    });
    return reply.redirect(`${mediaBasePath}?status=regenerated&selected=${encodeURIComponent(updated.file_id)}`);
}
async function handleMediaDelete(req, reply, ctx, panelMode) {
    if (!requireAuth(req, reply, ctx))
        return;
    if (panelMode === 'super_admin' && !requireSuperAdmin(req, reply))
        return;
    const session = req.cmsSession;
    requireValidCsrf(req, session.csrfToken);
    const { fileId } = req.params;
    const mediaBasePath = panelMode === 'tenant_admin' ? '/admin/media' : '/super-admin/media';
    const enterprise = await buildEnterpriseViewData(req, ctx, panelMode);
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
        return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    const res = await ctx.media.deleteMediaItem({ fileId, tenantId });
    if (!res.deleted) {
        return reply.redirect(`${mediaBasePath}?error=` + encodeURIComponent('Media item not found in active tenant.'));
    }
    invalidateBrandingCache(tenantId);
    await ctx.audit.log({
        eventType: 'media.deleted',
        tenantId,
        actorEmail: session.email,
        ipAddress: getClientIp(req),
        summary: `Deleted media asset "${res.item?.original_name || fileId}" from ${res.item?.provider || 'storage'}`,
    });
    return reply.redirect(`${mediaBasePath}?status=deleted`);
}
async function handleUseMediaForBranding(req, reply, ctx, panelMode) {
    if (!requireAuth(req, reply, ctx))
        return;
    if (panelMode === 'super_admin' && !requireSuperAdmin(req, reply))
        return;
    const session = req.cmsSession;
    requireValidCsrf(req, session.csrfToken);
    const { fileId } = req.params;
    const body = (req.body || {});
    const mediaBasePath = panelMode === 'tenant_admin' ? '/admin/media' : '/super-admin/media';
    const redirectTarget = safeMediaRedirect(body.redirect_to, mediaBasePath);
    const slot = String(body.slot || '').trim();
    const slotMeta = BRANDING_SLOT_MAP[slot];
    if (!slotMeta) {
        return reply.redirect(`${redirectTarget}?error=` + encodeURIComponent('Invalid branding slot.'));
    }
    const enterprise = await buildEnterpriseViewData(req, ctx, panelMode);
    const tenantId = enterprise.activeTenant.tenant_id;
    if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
        return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
    }
    const item = await ctx.media.getMediaItem(fileId, tenantId);
    if (!item) {
        return reply.redirect(`${redirectTarget}?error=` + encodeURIComponent('Media item not found in active tenant.'));
    }
    const content = await ctx.media.readMediaBytes(item);
    if (!content) {
        return reply.redirect(`${redirectTarget}?error=` + encodeURIComponent('Unable to read media file from storage.'));
    }
    const check = validateBrandingImageBuffer(item.original_name, content.buffer);
    if (!check.ok) {
        return reply.redirect(`${redirectTarget}?error=` + encodeURIComponent(check.reason));
    }
    if (slot === 'favicon') {
        try {
            await convertAndStoreFaviconVariants({
                ctx,
                tenantId,
                fileId: item.file_id,
                buffer: content.buffer,
                mimeType: check.mime,
                fitMode: body.fit_mode === 'cover' ? 'cover' : 'contain',
            });
        }
        catch (err) {
            return reply.redirect(`${redirectTarget}?error=` + encodeURIComponent(err instanceof Error ? err.message : 'Favicon conversion failed.'));
        }
    }
    const db = ctx.dbManager.get();
    const now = new Date().toISOString();
    const existing = await db.query(`SELECT id FROM ${db.table('tenant_branding')} WHERE tenant_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1`, [tenantId]);
    if (existing.rows[0]) {
        await db.query(`UPDATE ${db.table('tenant_branding')}
          SET ${slotMeta.refCol} = ?, ${slotMeta.fileIdCol} = ?, updated_by = ?, updated_at = ?
        WHERE id = ?`, [fileId, fileId, session.email, now, existing.rows[0].id]);
    }
    else {
        await db.query(`INSERT INTO ${db.table('tenant_branding')}
        (tenant_id, app_id, theme_slug, primary_color, accent_color, ${slotMeta.refCol}, ${slotMeta.fileIdCol}, updated_by, updated_at)
       VALUES (?, ?, 'baskethunt-enterprise', '#FF6B00', '#111318', ?, ?, ?, ?)`, [tenantId, DEFAULT_APP_ID, fileId, fileId, session.email, now]);
    }
    invalidateBrandingCache(tenantId);
    await ctx.audit.log({
        eventType: 'branding.media_assigned',
        tenantId,
        actorEmail: session.email,
        ipAddress: getClientIp(req),
        summary: `Assigned media "${item.original_name}" (${fileId}) to ${slotMeta.label}`,
    });
    const sep = redirectTarget.includes('?') ? '&' : '?';
    const suffix = redirectTarget === '/media' || redirectTarget === '/admin/media'
        ? `status=branding_updated&selected=${encodeURIComponent(fileId)}`
        : `status=asset_uploaded`;
    return reply.redirect(`${redirectTarget}${sep}${suffix}`);
}
async function serveMediaFile(req, reply, ctx, options) {
    const { fileId } = req.params;
    const query = req.query;
    if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
        return reply.code(404).send({ error: 'Media asset unavailable.' });
    }
    const item = await ctx.media.getMediaItem(fileId);
    if (!item) {
        return reply.code(404).send({ error: 'Media asset not found.' });
    }
    if (options.publicOnly && item.visibility !== 'public') {
        return reply.code(404).send({ error: 'Public media asset not found.' });
    }
    const isPublic = item.visibility === 'public';
    if (!isPublic) {
        if (!requireAuth(req, reply, ctx))
            return;
        const session = req.cmsSession;
        if (!(await assertTenantAccess(ctx, session.adminId, session.role, item.tenant_id))) {
            return reply.code(404).send({ error: 'Media asset not found in authorized tenant scope.' });
        }
        if (session.role !== 'super_admin') {
            const ipEval = await ctx.ipPolicy.evaluate(item.tenant_id, item.app_id, getClientIp(req));
            if (!ipEval.allowed) {
                return reply.code(403).send({ error: 'Access restricted by tenant IP security policy.' });
            }
        }
    }
    const requestedVariant = query.variant && isValidVariantKey(query.variant) ? query.variant : null;
    if (requestedVariant && query.download !== '1' && item.isImage) {
        const variantData = await readOrGenerateVariant(ctx, item.file_id, item.tenant_id, requestedVariant, item.mime_type);
        if (variantData) {
            const etag = `"${variantData.etag}"`;
            if (req.headers['if-none-match'] === etag) {
                return reply.code(304).send();
            }
            reply.header('X-Content-Type-Options', 'nosniff');
            reply.header('ETag', etag);
            reply.header('Cache-Control', isPublic
                ? (query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=3600')
                : 'private, max-age=86400, must-revalidate');
            const safeName = item.original_name.replace(/["\r\n\\]/g, '_');
            reply.header('Content-Disposition', `inline; filename="${safeName}"`);
            return reply.type(variantData.mimeType).send(variantData.buffer);
        }
    }
    const content = await ctx.media.readMediaBytes(item);
    if (!content) {
        return reply.code(404).send({ error: 'Media object bytes unavailable in active storage.' });
    }
    const forceDownload = query.download === '1' || (!options.previewMode && !isInlinePreviewSafeMime(item.mime_type)) || !isInlinePreviewSafeMime(item.mime_type);
    const safeName = item.original_name.replace(/["\r\n\\]/g, '_');
    const etag = item.checksum_sha256 ? `"${item.checksum_sha256.slice(0, 16)}"` : undefined;
    if (etag && !forceDownload && req.headers['if-none-match'] === etag) {
        return reply.code(304).send();
    }
    reply.header('X-Content-Type-Options', 'nosniff');
    if (etag)
        reply.header('ETag', etag);
    reply.header('Cache-Control', forceDownload
        ? 'private, no-store'
        : isPublic
            ? 'public, max-age=3600'
            : 'private, max-age=3600, must-revalidate');
    if (item.mime_type === 'image/svg+xml' || item.mime_type === 'application/pdf') {
        reply.header('Content-Security-Policy', 'sandbox');
    }
    if (forceDownload) {
        reply.header('Content-Disposition', `attachment; filename="${safeName}"`);
    }
    else {
        reply.header('Content-Disposition', `inline; filename="${safeName}"`);
    }
    return reply.type(content.mimeType || 'application/octet-stream').send(content.buffer);
}
/**
 * Registers Central Media Management UI, tenant-scoped media views,
 * branding assignment, and protected CMS media delivery routes.
 */
export function registerMediaRoutes(app, ctx) {
    // Super Admin Central Media Library
    app.get('/super-admin/media', (req, reply) => renderMediaLibraryPage(req, reply, ctx, 'super_admin'));
    app.post('/super-admin/media/upload', (req, reply) => handleMediaUpload(req, reply, ctx, 'super_admin'));
    app.post('/super-admin/media/:fileId/update', (req, reply) => handleMediaMetadataUpdate(req, reply, ctx, 'super_admin'));
    app.post('/super-admin/media/:fileId/regenerate-metadata', (req, reply) => handleMediaMetadataRegenerate(req, reply, ctx, 'super_admin'));
    app.post('/super-admin/media/:fileId/reoptimize', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const { fileId } = req.params;
        const result = await optimizeMediaItem(ctx, fileId, tenantId, { force: true });
        const status = result?.status === 'optimized' ? 'reoptimized' : 'updated';
        return reply.redirect(`/super-admin/media?selected=${encodeURIComponent(fileId)}&status=${status}`);
    });
    app.post('/super-admin/media/reoptimize-missing', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        requireValidCsrf(req, session.csrfToken);
        const enterprise = await buildEnterpriseViewData(req, ctx, 'super_admin');
        const tenantId = enterprise.activeTenant.tenant_id;
        const summary = await regenerateMissingVariants(ctx, { tenantId, batchSize: 10 });
        return reply.redirect(`/super-admin/media?status=batch_reoptimized&msg=${encodeURIComponent(`Optimized ${summary.optimized} existing image(s) (${summary.skipped} already up-to-date, ${summary.failed} skipped/failed).`)}`);
    });
    app.post('/super-admin/media/:fileId/delete', (req, reply) => handleMediaDelete(req, reply, ctx, 'super_admin'));
    app.post('/super-admin/media/:fileId/use-branding', (req, reply) => handleUseMediaForBranding(req, reply, ctx, 'super_admin'));
    // On-demand attachment JSON endpoint for Media Library modal
    const handleGetMediaItemJson = async (req, reply, panelMode) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (panelMode === 'super_admin' && !requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const enterprise = await buildEnterpriseViewData(req, ctx, panelMode);
        const tenantId = enterprise.activeTenant.tenant_id;
        if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
            return reply.code(403).send({ ok: false, error: 'Unauthorized tenant scope.' });
        }
        const { fileId } = req.params;
        const item = await ctx.media.getMediaItem(fileId, tenantId);
        if (!item) {
            return reply.code(404).send({ ok: false, error: 'Media item not found.' });
        }
        return reply.send({ ok: true, item: sanitizeMediaItemForModal(item) });
    };
    app.get('/super-admin/media/item/:fileId', (req, reply) => handleGetMediaItemJson(req, reply, 'super_admin'));
    app.get('/admin/media/item/:fileId', (req, reply) => handleGetMediaItemJson(req, reply, 'tenant_admin'));
    // Media Picker JSON endpoint (used by Super Admin Design picker modal)
    app.get('/super-admin/media/picker', async (req, reply) => {
        if (!requireAuth(req, reply, ctx))
            return;
        if (!requireSuperAdmin(req, reply))
            return;
        const session = req.cmsSession;
        const enterprise = await buildEnterpriseViewData(req, ctx);
        const tenantId = enterprise.activeTenant.tenant_id;
        if (!(await assertTenantAccess(ctx, session.adminId, session.role, tenantId))) {
            return reply.code(403).send({ error: 'Unauthorized tenant scope.' });
        }
        const items = await ctx.media.listTenantMedia({
            tenantId,
            type: 'image',
            limit: 60,
        });
        return reply.send({
            ok: true,
            tenantId,
            items: items.map((i) => ({
                file_id: i.file_id,
                title: i.title,
                original_name: i.original_name,
                mime_type: i.mime_type,
                sizeFormatted: i.sizeFormatted,
                provider: i.provider,
                previewUrl: i.thumbnailUrl,
            })),
        });
    });
    // Canonical CMS Media Delivery Routes (forced CMS routing instead of raw bucket URLs)
    app.get('/media/file/:fileId', (req, reply) => serveMediaFile(req, reply, ctx, { previewMode: false, publicOnly: false }));
    app.get('/media/preview/:fileId', (req, reply) => serveMediaFile(req, reply, ctx, { previewMode: true, publicOnly: false }));
    app.get('/media/public/:fileId', (req, reply) => serveMediaFile(req, reply, ctx, { previewMode: true, publicOnly: true }));
    app.get('/media/signed/:fileId', async (req, reply) => {
        const { fileId } = req.params;
        const token = String(req.query.token || '');
        const check = verifyStorageDownloadToken(ctx, token);
        if (!check.valid || check.fileId !== fileId) {
            return reply.code(403).send({ error: check.valid ? 'Token file mismatch.' : check.reason });
        }
        const item = await ctx.media.getMediaItem(fileId, check.tenantId);
        if (!item)
            return reply.code(404).send({ error: 'Media item not found.' });
        const content = await ctx.media.readMediaBytes(item);
        if (!content)
            return reply.code(404).send({ error: 'Media bytes unavailable.' });
        reply.header('X-Content-Type-Options', 'nosniff');
        reply.header('Cache-Control', 'private, no-store');
        return reply.type(content.mimeType).send(content.buffer);
    });
}
