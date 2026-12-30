import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../core/app-context.js';
import { formatBytes } from '../utilities/format.js';
import { DEFAULT_APP_ID } from './bootstrap.js';
import {
  deleteObjectFromCloud,
  downloadObjectFromCloud,
  getStorageState,
  uploadObjectToCloud,
} from './s3-storage-service.js';
import {
  formatDimensions,
  generateLayeredMediaMetadata,
  getMediaExtendedMeta,
  getMediaOptimizationPolicy,
  saveMediaExtendedMeta,
  type MediaExtendedMeta,
} from './media-metadata.js';
import {
  parseDerivativesJson,
  removeMediaVariantsFromDisk,
  scheduleMediaOptimization,
  type MediaDerivativesMetadata,
} from './image-optimizer.js';

export type MediaSourceContext = 'library' | 'branding' | 'avatar' | 'storage' | 'api';
export type MediaVisibility = 'private' | 'public';
export type MediaCategory = 'image' | 'video' | 'document' | 'archive' | 'other';
export type BrandingSlot = 'header_logo' | 'collapse_logo' | 'favicon';

export const BRANDING_SLOT_MAP = {
  header_logo: { refCol: 'header_logo_ref', fileIdCol: 'header_logo_file_id', label: 'Header Logo' },
  collapse_logo: { refCol: 'collapse_logo_ref', fileIdCol: 'collapse_logo_file_id', label: 'Collapsed Sidebar Icon' },
  favicon: { refCol: 'favicon_ref', fileIdCol: 'favicon_file_id', label: 'Site Icon (Favicon)' },
} as const;

export interface VariantDetailItem {
  key: string;
  label: string;
  width: number;
  height: number;
  bytes: number;
  sizeFormatted: string;
  mime: string;
}

export interface MediaRecord {
  id: number;
  file_id: string;
  tenant_id: string;
  app_id: string;
  owner_email: string;
  original_name: string;
  title: string;
  alt_text: string;
  caption: string;
  source_context: MediaSourceContext | string;
  storage_ref: string;
  provider: string;
  provider_config_id?: string | null;
  bucket: string | null;
  etag: string | null;
  mime_type: string;
  size_bytes: number;
  sizeFormatted: string;
  checksum_sha256: string;
  visibility: MediaVisibility | string;
  category: MediaCategory | string;
  created_at: string;
  updated_at: string;
  media_id: string | null;
  processing_status: string | null;
  isImage: boolean;
  isVideo: boolean;
  isAudio: boolean;
  isPdf: boolean;
  previewUrl: string;
  thumbnailUrl: string;
  thumb150Url: string;
  med640Url: string;
  lg1280Url: string;
  deliveryUrl: string;
  publicUrl: string | null;
  optimizationStatus: 'optimized' | 'processing' | 'failed' | 'original_only';
  optimizedSizeBytes: number | null;
  optimizedSizeFormatted: string | null;
  savingsPercent: number;
  previewVariantKey: string | null;
  previewVariantLabel: string | null;
  previewVariantBytes: number | null;
  previewVariantSizeFormatted: string | null;
  previewSavingsPercent: number;
  totalVariantsBytes: number;
  totalVariantsFormatted: string;
  totalStorageBytes: number;
  totalStorageFormatted: string;
  variantDetails: VariantDetailItem[];
  derivatives: MediaDerivativesMetadata | null;
  width?: number | null;
  height?: number | null;
  dimensionsText?: string | null;
  description?: string;
  isDecorative?: boolean;
  needsReview?: boolean;
  metadataSource?: string;
}

export interface MediaListFilter {
  tenantId: string;
  type?: string;
  source?: string;
  provider?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface MediaStats {
  totalFiles: number;
  totalBytes: number;
  totalFormatted: string;
  imageCount: number;
  videoCount: number;
  documentCount: number;
  archiveCount: number;
  cloudCount: number;
  localCount: number;
}

const ARCHIVE_EXTS = new Set(['.zip', '.tar', '.gz', '.tgz', '.rar', '.7z', '.bz2']);
const DOC_EXTS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.csv', '.txt', '.md', '.json', '.xml']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.ico', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogg']);
const PROHIBITED_EXEC_EXTS = new Set(['.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.sh', '.bash', '.ps1', '.php', '.phtml', '.jsp', '.asp', '.aspx', '.dll', '.so']);

const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/svg+xml',
  'image/avif',
]);

export function sanitizeSvgContent(buf: Buffer): { ok: true } | { ok: false; reason: string } {
  if (buf.length > 512 * 1024) {
    return { ok: false, reason: 'SVG asset exceeds 512 KB limit.' };
  }
  const text = buf.toString('utf8');
  if (!/<svg[\s>]/i.test(text)) {
    return { ok: false, reason: 'Invalid SVG file structure.' };
  }
  const dangerousSvgPattern =
    /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|vbscript:|data:text\/html/i;
  if (dangerousSvgPattern.test(text)) {
    return { ok: false, reason: 'SVG rejected: embedded scripts, event handlers, or active content are prohibited.' };
  }
  return { ok: true };
}

export function validateBrandingImageBuffer(
  filename: string,
  buf: Buffer
): { ok: true; ext: string; mime: string } | { ok: false; reason: string } {
  if (buf.length === 0) return { ok: false, reason: 'Uploaded image file is empty.' };
  if (buf.length > 2 * 1024 * 1024) return { ok: false, reason: 'Branding asset must be 2 MB or smaller.' };

  const ext = path.extname(filename).toLowerCase();
  const isPng = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp =
    buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  const isIco = buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00;

  if (ext === '.png' && isPng) return { ok: true, ext: '.png', mime: 'image/png' };
  if ((ext === '.jpg' || ext === '.jpeg') && isJpg) return { ok: true, ext: '.jpg', mime: 'image/jpeg' };
  if (ext === '.webp' && isWebp) return { ok: true, ext: '.webp', mime: 'image/webp' };
  if (ext === '.ico' && isIco) return { ok: true, ext: '.ico', mime: 'image/x-icon' };

  if (ext === '.svg') {
    const svgCheck = sanitizeSvgContent(buf);
    if (!svgCheck.ok) return svgCheck;
    return { ok: true, ext: '.svg', mime: 'image/svg+xml' };
  }

  return { ok: false, reason: 'Unsupported or mismatched image format. Allowed: PNG, JPG, WEBP, SVG, ICO.' };
}

export function validateAvatarBuffer(
  buf: Buffer
): { ok: true; ext: string; mime: string } | { ok: false; reason: string } {
  if (buf.length === 0 || buf.length > 2 * 1024 * 1024) {
    return { ok: false, reason: 'Photo must be between 1 byte and 2 MB.' };
  }
  const isPng = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (isPng) return { ok: true, ext: '.png', mime: 'image/png' };
  const isJpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (isJpg) return { ok: true, ext: '.jpg', mime: 'image/jpeg' };
  const isWebp =
    buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if (isWebp) return { ok: true, ext: '.webp', mime: 'image/webp' };
  return { ok: false, reason: 'Unsupported image format. Upload PNG, JPG, or WebP.' };
}

export function categorizeMimeAndExt(mime: string, filename: string): MediaCategory {
  const m = (mime || '').toLowerCase();
  const ext = path.extname(filename || '').toLowerCase();
  if (m.startsWith('image/') || IMAGE_EXTS.has(ext)) return 'image';
  if (m.startsWith('video/') || VIDEO_EXTS.has(ext)) return 'video';
  if (ARCHIVE_EXTS.has(ext) || m.includes('zip') || m.includes('tar') || m.includes('gzip') || m.includes('7z') || m.includes('compressed')) {
    return 'archive';
  }
  if (
    m === 'application/pdf' ||
    m.startsWith('text/') ||
    m.includes('document') ||
    m.includes('spreadsheet') ||
    m.includes('presentation') ||
    m.includes('msword') ||
    m.includes('excel') ||
    m.includes('powerpoint') ||
    DOC_EXTS.has(ext)
  ) {
    return 'document';
  }
  if (m.startsWith('audio/')) return 'other';
  return 'other';
}

function defaultTitleFromFilename(filename: string): string {
  const base = path.basename(filename, path.extname(filename));
  const cleaned = base.replace(/[_-]+/g, ' ').trim();
  return cleaned || filename;
}

export function isInlinePreviewSafeMime(mime: string): boolean {
  const m = (mime || '').toLowerCase().split(';')[0]!.trim();
  return (
    SAFE_INLINE_IMAGE_MIMES.has(m) ||
    m === 'application/pdf' ||
    m === 'video/mp4' ||
    m === 'video/webm' ||
    m === 'video/ogg' ||
    m.startsWith('audio/') ||
    m === 'text/plain'
  );
}

interface RawMediaRow {
  id: number;
  file_id: string;
  tenant_id: string;
  app_id: string;
  owner_email: string;
  original_name: string;
  title?: string | null;
  alt_text?: string | null;
  caption?: string | null;
  source_context?: string | null;
  storage_ref: string;
  provider: string;
  provider_config_id?: string | null;
  bucket?: string | null;
  etag?: string | null;
  mime_type: string;
  size_bytes: number;
  checksum_sha256: string;
  visibility: string;
  category: string;
  created_at: string;
  updated_at?: string | null;
  media_id?: string | null;
  processing_status?: string | null;
  derivatives_json?: string | null;
}

function mapMediaRow(row: RawMediaRow, extMeta?: MediaExtendedMeta): MediaRecord {
  const mime = String(row.mime_type || 'application/octet-stream').toLowerCase();
  const cat = (row.category || categorizeMimeAndExt(mime, row.original_name)) as MediaCategory;
  const isImage = cat === 'image' || mime.startsWith('image/');
  const isVideo = cat === 'video' || mime.startsWith('video/');
  const isAudio = mime.startsWith('audio/');
  const isPdf = mime === 'application/pdf' || row.original_name.toLowerCase().endsWith('.pdf');
  const visibility: MediaVisibility = row.visibility === 'public' ? 'public' : 'private';
  const width = extMeta?.width ?? null;
  const height = extMeta?.height ?? null;
  const dimensionsText = extMeta ? formatDimensions(extMeta) : null;
  const isDecorative = Boolean(extMeta?.isDecorative);
  const needsReview = Boolean(extMeta?.needsReview && !row.alt_text && !isDecorative);
  const derivatives = isImage ? parseDerivativesJson(row.derivatives_json) : null;
  const versionTag = encodeURIComponent(derivatives?.updatedAt || row.updated_at || row.created_at || '1');
  const encodedFileId = encodeURIComponent(row.file_id);
  const basePreview = `/media/preview/${encodedFileId}`;
  const optimizationStatus = derivatives?.status || (isImage ? 'processing' : 'original_only');
  const optimizedSizeBytes = derivatives?.primaryOptimizedBytes && derivatives.primaryOptimizedBytes > 0
    ? derivatives.primaryOptimizedBytes
    : null;

  const VARIANT_LABELS: Record<string, string> = {
    thumb_150: '150px WebP Thumbnail',
    grid_320: '320px WebP Grid',
    med_640: '640px WebP Medium Preview',
    lg_1280: '1280px WebP Large Preview',
    avatar_40: '40px WebP Avatar',
    avatar_80: '80px WebP Avatar',
    avatar_160: '160px WebP Avatar',
    avatar_320: '320px WebP Avatar',
    header_logo: 'Header Logo Variant',
    collapse_logo: 'Sidebar Icon Variant',
    web_480: '480px WebP Responsive',
    web_768: '768px WebP Responsive',
    web_1024: '1024px WebP Responsive',
    web_1536: '1536px WebP Responsive',
    web_1920: '1920px WebP Responsive',
  };

  const origBytes = Number(row.size_bytes || 0);
  const rawVariants = derivatives?.variants || {};
  const variantDetails: VariantDetailItem[] = Object.entries(rawVariants)
    .filter(([, v]) => Boolean(v && v.bytes > 0))
    .map(([key, v]) => ({
      key,
      label: VARIANT_LABELS[key] || key,
      width: v!.width,
      height: v!.height,
      bytes: v!.bytes,
      sizeFormatted: formatBytes(v!.bytes),
      mime: v!.mime,
    }));

  const preferredPreviewKey =
    (rawVariants.med_640 && 'med_640') ||
    (rawVariants.grid_320 && 'grid_320') ||
    (rawVariants.avatar_80 && 'avatar_80') ||
    (rawVariants.header_logo && 'header_logo') ||
    (variantDetails[0]?.key ?? null);
  const previewVariantObj = preferredPreviewKey ? rawVariants[preferredPreviewKey as keyof typeof rawVariants] : undefined;
  const previewVariantBytes = previewVariantObj ? previewVariantObj.bytes : null;
  const previewSavingsPercent =
    previewVariantBytes !== null && origBytes > 0
      ? Math.round(((origBytes - previewVariantBytes) / origBytes) * 1000) / 10
      : 0;
  const totalVariantsBytes =
    derivatives?.optimizedTotalBytes ?? variantDetails.reduce((acc, v) => acc + v.bytes, 0);
  const totalStorageBytes = origBytes + totalVariantsBytes;

  return {
    id: Number(row.id),
    file_id: row.file_id,
    tenant_id: row.tenant_id,
    app_id: row.app_id || DEFAULT_APP_ID,
    owner_email: row.owner_email,
    original_name: row.original_name,
    title: row.title && row.title.trim() ? row.title : defaultTitleFromFilename(row.original_name),
    alt_text: row.alt_text || '',
    caption: row.caption || '',
    source_context: row.source_context || 'library',
    storage_ref: row.storage_ref,
    provider: row.provider || 'local',
    provider_config_id: row.provider_config_id || null,
    bucket: row.bucket || null,
    etag: row.etag || null,
    mime_type: row.mime_type || 'application/octet-stream',
    size_bytes: Number(row.size_bytes || 0),
    sizeFormatted: formatBytes(Number(row.size_bytes || 0)),
    checksum_sha256: row.checksum_sha256,
    visibility,
    category: cat,
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at,
    media_id: row.media_id || null,
    width,
    height,
    dimensionsText,
    description: extMeta?.description || '',
    isDecorative,
    needsReview,
    metadataSource: extMeta?.metadataSource || (row.alt_text ? 'manual' : undefined),
    processing_status: row.processing_status || null,
    isImage,
    isVideo,
    isAudio,
    isPdf,
    previewUrl: basePreview,
    thumbnailUrl: isImage ? `${basePreview}?variant=grid_320&v=${versionTag}` : basePreview,
    thumb150Url: isImage ? `${basePreview}?variant=thumb_150&v=${versionTag}` : basePreview,
    med640Url: isImage ? `${basePreview}?variant=med_640&v=${versionTag}` : basePreview,
    lg1280Url: isImage ? `${basePreview}?variant=lg_1280&v=${versionTag}` : basePreview,
    deliveryUrl: `/media/file/${encodedFileId}`,
    publicUrl: visibility === 'public' ? `/media/public/${encodedFileId}` : null,
    optimizationStatus,
    optimizedSizeBytes,
    optimizedSizeFormatted: optimizedSizeBytes !== null ? formatBytes(optimizedSizeBytes) : null,
    savingsPercent: derivatives?.savingsPercent ?? 0,
    previewVariantKey: preferredPreviewKey,
    previewVariantLabel: preferredPreviewKey ? VARIANT_LABELS[preferredPreviewKey] || preferredPreviewKey : null,
    previewVariantBytes,
    previewVariantSizeFormatted: previewVariantBytes !== null ? formatBytes(previewVariantBytes) : null,
    previewSavingsPercent,
    totalVariantsBytes,
    totalVariantsFormatted: formatBytes(totalVariantsBytes),
    totalStorageBytes,
    totalStorageFormatted: formatBytes(totalStorageBytes),
    variantDetails,
    derivatives,
  };
}

/**
 * Central Media Management Service (PDF Sections 8.1, 10, 16.2, 18.1).
 * Every uploaded asset across the CMS (Media Library, Storage, Branding logos/favicons,
 * Profile avatars, and API/Plugin uploads) flows through this service and its
 * protected CMS media routes.
 */
export class MediaService {
  private readonly ctx: AppContext;

  constructor(ctx: AppContext) {
    this.ctx = ctx;
  }

  public async uploadMedia(params: {
    tenantId: string;
    appId?: string;
    ownerEmail: string;
    originalName: string;
    mimeType: string;
    buffer: Buffer;
    visibility?: MediaVisibility;
    sourceContext?: MediaSourceContext;
    title?: string;
    altText?: string;
    caption?: string;
  }): Promise<MediaRecord> {
    const originalName = path.basename(params.originalName || 'file.bin').slice(0, 220) || 'file.bin';
    const ext = path.extname(originalName).toLowerCase();
    const buf = params.buffer;

    if (!buf || buf.length === 0) {
      throw new Error('Uploaded file is empty.');
    }
    if (PROHIBITED_EXEC_EXTS.has(ext)) {
      throw new Error(`Executable/script extension "${ext}" is blocked by CMS security policy.`);
    }

    let finalMime = (params.mimeType || 'application/octet-stream').trim() || 'application/octet-stream';
    if (params.sourceContext === 'branding') {
      const check = validateBrandingImageBuffer(originalName, buf);
      if (!check.ok) throw new Error(check.reason);
      finalMime = check.mime;
    } else if (params.sourceContext === 'avatar') {
      const check = validateAvatarBuffer(buf);
      if (!check.ok) throw new Error(check.reason);
      finalMime = check.mime;
    } else if (ext === '.svg' || finalMime === 'image/svg+xml') {
      const svgCheck = sanitizeSvgContent(buf);
      if (!svgCheck.ok) throw new Error(svgCheck.reason);
      finalMime = 'image/svg+xml';
    }

    const db = this.ctx.dbManager.get();

    // Enforce storage_bytes quota only if tenant policy is restricted or metered with explicit positive limit
    const quotaRes = await db.query<{ policy_mode: string; limit_value: number | null; exhaustion_action: string }>(
      `SELECT policy_mode, limit_value, exhaustion_action FROM ${db.table('quota_policies')}
        WHERE tenant_id = ? AND resource_key = 'storage_bytes' LIMIT 1`,
      [params.tenantId]
    );
    const quota = quotaRes.rows[0];
    if (quota && quota.policy_mode === 'restricted' && quota.exhaustion_action === 'block') {
      throw new Error('Storage quota for this tenant is currently restricted.');
    }
    if (quota && quota.policy_mode === 'metered' && typeof quota.limit_value === 'number' && quota.limit_value > 0 && quota.exhaustion_action === 'block') {
      const usedRes = await db.query<{ total: number }>(
        `SELECT COALESCE(SUM(size_bytes), 0) AS total FROM ${db.table('storage_files')} WHERE tenant_id = ?`,
        [params.tenantId]
      );
      const currentUsed = Number(usedRes.rows[0]?.total || 0);
      if (currentUsed + buf.length > quota.limit_value) {
        throw new Error(`Upload exceeds tenant storage quota (${formatBytes(quota.limit_value)}).`);
      }
    }

    const policy = await getMediaOptimizationPolicy(this.ctx);
    const maxBytes = policy.maxUploadMb * 1024 * 1024;
    if (buf.length > maxBytes) {
      throw new Error(`Uploaded file exceeds configured maximum size (${policy.maxUploadMb} MB).`);
    }

    const fileId = `fil_${crypto.randomBytes(8).toString('hex')}`;
    const safeFilePart = originalName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storedName = `${fileId}_${safeFilePart}`;
    const checksum = crypto.createHash('sha256').update(buf).digest('hex');
    const category = categorizeMimeAndExt(finalMime, originalName);
    const visibility: MediaVisibility = params.visibility === 'public' ? 'public' : 'private';
    const sourceContext: MediaSourceContext = params.sourceContext || 'library';
    const generated = await generateLayeredMediaMetadata({
      ctx: this.ctx,
      filename: originalName,
      mimeType: finalMime,
      buffer: buf,
      sourceContext,
      userTitle: params.title,
      userAltText: params.altText,
      userCaption: params.caption,
    });
    const title = generated.title;
    const altText = generated.altText;
    const caption = generated.caption;
    const appId = params.appId || DEFAULT_APP_ID;
    const now = new Date().toISOString();

    const storageState = await getStorageState(this.ctx);
    let usedProvider = 'local';
    let usedProviderConfigId: string | null = null;
    let bucket: string | null = null;
    let etag: string | null = null;
    let storageRef = `${params.tenantId}/${storedName}`;

    if (storageState.activeProvider !== 'local' && storageState.centralStatus === 'verified') {
      const uploaded = await uploadObjectToCloud({
        ctx: this.ctx,
        tenantId: params.tenantId,
        storedRef: storedName,
        data: buf,
        contentType: finalMime,
      });
      usedProvider = storageState.activeProvider;
      usedProviderConfigId = storageState.config.configId || null;
      bucket = uploaded.bucket;
      etag = uploaded.etag;
      storageRef = uploaded.objectKey;
    } else {
      const mediaRoot = path.resolve(this.ctx.paths.storageDir, 'media');
      const tenantDir = path.resolve(mediaRoot, params.tenantId);
      if (!tenantDir.startsWith(mediaRoot + path.sep)) {
        throw new Error('Unsafe tenant storage path rejected.');
      }
      fs.mkdirSync(tenantDir, { recursive: true, mode: 0o750 });
      const fullPath = path.resolve(tenantDir, storedName);
      if (!fullPath.startsWith(tenantDir + path.sep)) {
        throw new Error('Unsafe object path rejected.');
      }
      fs.writeFileSync(fullPath, buf, { mode: 0o640 });
    }

    await db.query(
      `INSERT INTO ${db.table('storage_files')}
        (file_id, tenant_id, app_id, owner_email, original_name, title, alt_text, caption, source_context,
         storage_ref, provider, provider_config_id, bucket, etag, mime_type, size_bytes, checksum_sha256, visibility, category, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        fileId,
        params.tenantId,
        appId,
        params.ownerEmail,
        originalName,
        title,
        altText || null,
        caption || null,
        sourceContext,
        storageRef,
        usedProvider,
        usedProviderConfigId,
        bucket,
        etag,
        finalMime,
        buf.length,
        checksum,
        visibility,
        category,
        now,
        now,
      ]
    );

    // Sync Media Optimization policy record for images & videos (never transcode videos locally!)
    let mediaId: string | null = null;
    if (category === 'image' || category === 'video') {
      mediaId = `med_${crypto.randomBytes(6).toString('hex')}`;
      const processingStatus = category === 'video' ? 'original_only_no_local_transcode' : 'webp_ready_fallback_original';
      const derivatives =
        category === 'video'
          ? { policy: 'No local video transcoding. Serve original until Central outputs 360p/480p/720p.', variants: [] }
          : { variants: ['original', 'webp-optimized-ready'] };
      await db.query(
        `INSERT INTO ${db.table('media_assets')}
          (media_id, file_id, tenant_id, app_id, media_type, original_ref, processing_status, derivatives_json, processor_mode, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'local', ?)`,
        [mediaId, fileId, params.tenantId, appId, category, originalName, processingStatus, JSON.stringify(derivatives), now]
      );
    }

    // Meter storage_bytes idempotently + record standard file_uploaded analytics event
    const periodMonth = now.slice(0, 7);
    const usageExists = await db.query<{ id: number }>(
      `SELECT id FROM ${db.table('usage_events')} WHERE idempotency_key = ? LIMIT 1`,
      [`usage_upload_${fileId}`]
    );
    if (usageExists.rows.length === 0) {
      await db.query(
        `INSERT INTO ${db.table('usage_events')}
          (idempotency_key, tenant_id, app_id, resource_key, amount, period_month, recorded_at)
         VALUES (?, ?, ?, 'storage_bytes', ?, ?, ?)`,
        [`usage_upload_${fileId}`, params.tenantId, appId, buf.length, periodMonth, now]
      );
    }

    await db.query(
      `INSERT INTO ${db.table('analytics_events')} (event_id, event_name, tenant_id, app_id, actor_ref, payload_json, created_at)
       VALUES (?, 'file_uploaded', ?, ?, ?, ?, ?)`,
      [
        `evt_${crypto.randomBytes(8).toString('hex')}`,
        params.tenantId,
        appId,
        params.ownerEmail,
        JSON.stringify({ fileId, category, sourceContext, sizeBytes: buf.length, provider: usedProvider }),
        now,
      ]
    );

    await saveMediaExtendedMeta(this.ctx, fileId, generated.meta);

    if (category === 'image') {
      scheduleMediaOptimization(this.ctx, fileId, params.tenantId);
    }

    return (await this.getMediaItem(fileId, params.tenantId))!;
  }

  public async getMediaItem(fileId: string, tenantId?: string): Promise<MediaRecord | null> {
    const db = this.ctx.dbManager.get();
    const params: unknown[] = [fileId];
    let sql = `
      SELECT sf.*, ma.media_id AS media_id, ma.processing_status AS processing_status, ma.derivatives_json AS derivatives_json
        FROM ${db.table('storage_files')} sf
        LEFT JOIN ${db.table('media_assets')} ma ON ma.file_id = sf.file_id AND ma.tenant_id = sf.tenant_id
       WHERE sf.file_id = ?`;
    if (tenantId) {
      sql += ` AND sf.tenant_id = ?`;
      params.push(tenantId);
    }
    sql += ` LIMIT 1`;
    const res = await db.query<RawMediaRow>(sql, params);
    const row = res.rows[0];
    if (!row) return null;
    const extMeta = await getMediaExtendedMeta(this.ctx, row.file_id);
    return mapMediaRow(row, extMeta);
  }

  public async listTenantMedia(filter: MediaListFilter): Promise<MediaRecord[]> {
    const db = this.ctx.dbManager.get();
    const params: unknown[] = [filter.tenantId];
    const where: string[] = ['sf.tenant_id = ?'];

    if (filter.type && filter.type !== 'all') {
      where.push('sf.category = ?');
      params.push(filter.type);
    }
    if (filter.source && filter.source !== 'all') {
      where.push('sf.source_context = ?');
      params.push(filter.source);
    }
    if (filter.provider === 'local') {
      where.push(`sf.provider = 'local'`);
    } else if (filter.provider === 'cloud') {
      where.push(`sf.provider <> 'local'`);
    }
    if (filter.q && filter.q.trim()) {
      const like = `%${filter.q.trim()}%`;
      where.push(`(sf.original_name LIKE ? OR sf.title LIKE ? OR sf.alt_text LIKE ? OR sf.file_id LIKE ?)`);
      params.push(like, like, like, like);
    }

    const rawLimit = Math.trunc(Number(filter.limit));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 100;
    const rawOffset = Math.trunc(Number(filter.offset));
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

    const sql = `
      SELECT sf.*, ma.media_id AS media_id, ma.processing_status AS processing_status, ma.derivatives_json AS derivatives_json
        FROM ${db.table('storage_files')} sf
        LEFT JOIN ${db.table('media_assets')} ma ON ma.file_id = sf.file_id AND ma.tenant_id = sf.tenant_id
       WHERE ${where.join(' AND ')}
       ORDER BY sf.id DESC
       LIMIT ${limit} OFFSET ${offset}`;

    const res = await db.query<RawMediaRow>(sql, params);
    const metaRows = await db.query<{ setting_key: string; setting_value: string }>(
      `SELECT setting_key, setting_value FROM ${db.table('settings')} WHERE setting_group = ?`,
      ['media_item_meta']
    );
    const metaMap = new Map<string, MediaExtendedMeta>();
    for (const mr of metaRows.rows) {
      if (mr.setting_key.startsWith('media_meta:')) {
        try {
          metaMap.set(mr.setting_key.slice('media_meta:'.length), JSON.parse(mr.setting_value) as MediaExtendedMeta);
        } catch {
          // ignore malformed meta
        }
      }
    }
    return res.rows.map((r) => mapMediaRow(r, metaMap.get(r.file_id)));
  }

  public async getTenantMediaStats(tenantId: string): Promise<MediaStats> {
    const db = this.ctx.dbManager.get();
    const res = await db.query<{ category: string; provider: string; size_bytes: number }>(
      `SELECT category, provider, size_bytes FROM ${db.table('storage_files')} WHERE tenant_id = ?`,
      [tenantId]
    );
    let totalBytes = 0;
    let imageCount = 0;
    let videoCount = 0;
    let documentCount = 0;
    let archiveCount = 0;
    let cloudCount = 0;
    let localCount = 0;
    for (const r of res.rows) {
      totalBytes += Number(r.size_bytes || 0);
      if (r.category === 'image') imageCount++;
      else if (r.category === 'video') videoCount++;
      else if (r.category === 'document') documentCount++;
      else if (r.category === 'archive') archiveCount++;
      if (r.provider === 'local') localCount++;
      else cloudCount++;
    }
    return {
      totalFiles: res.rows.length,
      totalBytes,
      totalFormatted: formatBytes(totalBytes),
      imageCount,
      videoCount,
      documentCount,
      archiveCount,
      cloudCount,
      localCount,
    };
  }

  public async readMediaBytes(item: MediaRecord): Promise<{ buffer: Buffer; mimeType: string } | null> {
    if (item.provider !== 'local') {
      try {
        const cloudObj = await downloadObjectFromCloud({
          ctx: this.ctx,
          tenantId: item.tenant_id,
          storageRef: item.storage_ref,
          provider: item.provider,
          providerConfigId: (item as RawMediaRow).provider_config_id || null,
        });
        if (cloudObj) {
          return {
            buffer: cloudObj.body,
            mimeType: item.mime_type || cloudObj.contentType || 'application/octet-stream',
          };
        }
      } catch {
        // Fall through to check preserved local original if present
      }
    }

    const mediaRoot = path.resolve(this.ctx.paths.storageDir, 'media');
    const localCandidate = item.storage_ref.includes(item.tenant_id)
      ? path.resolve(mediaRoot, item.storage_ref)
      : path.resolve(mediaRoot, item.tenant_id, path.basename(item.storage_ref));
    if (localCandidate.startsWith(mediaRoot + path.sep) && fs.existsSync(localCandidate)) {
      return {
        buffer: fs.readFileSync(localCandidate),
        mimeType: item.mime_type || 'application/octet-stream',
      };
    }

    // Fallback check for preserved file keyed by basename inside tenant folder
    const fallbackInTenant = path.resolve(mediaRoot, item.tenant_id, path.basename(item.storage_ref));
    if (fallbackInTenant.startsWith(mediaRoot + path.sep) && fs.existsSync(fallbackInTenant)) {
      return {
        buffer: fs.readFileSync(fallbackInTenant),
        mimeType: item.mime_type || 'application/octet-stream',
      };
    }

    return null;
  }

  public async updateMediaMetadata(params: {
    fileId: string;
    tenantId: string;
    title?: string;
    altText?: string;
    caption?: string;
    description?: string;
    isDecorative?: boolean;
    visibility?: MediaVisibility;
  }): Promise<MediaRecord | null> {
    const db = this.ctx.dbManager.get();
    const existing = await this.getMediaItem(params.fileId, params.tenantId);
    if (!existing) return null;

    const title = (params.title ?? existing.title).trim().slice(0, 220) || existing.original_name;
    const isDecorative = params.isDecorative ?? existing.isDecorative ?? false;
    const altText = isDecorative ? '' : (params.altText ?? existing.alt_text).trim().slice(0, 240);
    const caption = (params.caption ?? existing.caption).trim().slice(0, 1000);
    const description = (params.description ?? existing.description ?? '').trim().slice(0, 2000);
    const visibility: MediaVisibility = params.visibility === 'public' ? 'public' : params.visibility === 'private' ? 'private' : (existing.visibility as MediaVisibility);
    const now = new Date().toISOString();

    await db.query(
      `UPDATE ${db.table('storage_files')}
          SET title = ?, alt_text = ?, caption = ?, visibility = ?, updated_at = ?
        WHERE file_id = ? AND tenant_id = ?`,
      [title, altText || null, caption || null, visibility, now, params.fileId, params.tenantId]
    );
    const prevMeta = await getMediaExtendedMeta(this.ctx, params.fileId);
    await saveMediaExtendedMeta(this.ctx, params.fileId, {
      ...prevMeta,
      description,
      isDecorative,
      needsReview: !isDecorative && !altText && existing.isImage ? true : false,
      metadataSource: isDecorative ? 'decorative' : altText ? 'manual' : prevMeta.metadataSource,
    });
    return this.getMediaItem(params.fileId, params.tenantId);
  }

  public async regenerateMediaMetadata(fileId: string, tenantId: string): Promise<MediaRecord | null> {
    const existing = await this.getMediaItem(fileId, tenantId);
    if (!existing) return null;
    const data = await this.readMediaBytes(existing);
    if (!data) return existing;

    const generated = await generateLayeredMediaMetadata({
      ctx: this.ctx,
      filename: existing.original_name,
      mimeType: existing.mime_type,
      buffer: data.buffer,
      sourceContext: existing.source_context,
      userCaption: existing.caption,
      userDescription: existing.description,
      isDecorative: existing.isDecorative,
    });

    const db = this.ctx.dbManager.get();
    const now = new Date().toISOString();
    await db.query(
      `UPDATE ${db.table('storage_files')}
          SET title = ?, alt_text = ?, updated_at = ?
        WHERE file_id = ? AND tenant_id = ?`,
      [generated.title, generated.altText || null, now, fileId, tenantId]
    );
    await saveMediaExtendedMeta(this.ctx, fileId, generated.meta);
    return this.getMediaItem(fileId, tenantId);
  }

  public async deleteMediaItem(params: {
    fileId: string;
    tenantId: string;
  }): Promise<{ deleted: boolean; item?: MediaRecord }> {
    const existing = await this.getMediaItem(params.fileId, params.tenantId);
    if (!existing) return { deleted: false };

    if (existing.provider !== 'local') {
      try {
        await deleteObjectFromCloud({
          ctx: this.ctx,
          tenantId: existing.tenant_id,
          storageRef: existing.storage_ref,
          provider: existing.provider,
          providerConfigId: (existing as RawMediaRow).provider_config_id || null,
        });
      } catch {
        // Proceed with cleanup if cloud object was already purged
      }
    }

    const mediaRoot = path.resolve(this.ctx.paths.storageDir, 'media');
    const localPaths = [
      path.resolve(mediaRoot, existing.storage_ref),
      path.resolve(mediaRoot, existing.tenant_id, path.basename(existing.storage_ref)),
    ];
    for (const lp of localPaths) {
      if (lp.startsWith(mediaRoot + path.sep) && fs.existsSync(lp)) {
        try {
          fs.unlinkSync(lp);
        } catch {
          // Non-fatal
        }
      }
    }

    const db = this.ctx.dbManager.get();
    const now = new Date().toISOString();

    // Clear any tenant branding or avatar pointers referencing this media item
    await db.query(
      `UPDATE ${db.table('tenant_branding')}
          SET header_logo_file_id = CASE WHEN header_logo_file_id = ? THEN NULL ELSE header_logo_file_id END,
              header_logo_ref = CASE WHEN header_logo_ref = ? THEN NULL ELSE header_logo_ref END,
              collapse_logo_file_id = CASE WHEN collapse_logo_file_id = ? THEN NULL ELSE collapse_logo_file_id END,
              collapse_logo_ref = CASE WHEN collapse_logo_ref = ? THEN NULL ELSE collapse_logo_ref END,
              favicon_file_id = CASE WHEN favicon_file_id = ? THEN NULL ELSE favicon_file_id END,
              favicon_ref = CASE WHEN favicon_ref = ? THEN NULL ELSE favicon_ref END,
              updated_at = ?
        WHERE tenant_id = ?
          AND (header_logo_file_id = ? OR collapse_logo_file_id = ? OR favicon_file_id = ?)`,
      [
        params.fileId,
        params.fileId,
        params.fileId,
        params.fileId,
        params.fileId,
        params.fileId,
        now,
        params.tenantId,
        params.fileId,
        params.fileId,
        params.fileId,
      ]
    );
    await db.query(
      `UPDATE ${db.table('administrators')} SET avatar_file_id = NULL, avatar_ref = NULL, updated_at = ? WHERE avatar_file_id = ?`,
      [now, params.fileId]
    );

    await db.query(
      `DELETE FROM ${db.table('media_assets')} WHERE file_id = ? AND tenant_id = ?`,
      [params.fileId, params.tenantId]
    );
    await db.query(
      `DELETE FROM ${db.table('storage_files')} WHERE file_id = ? AND tenant_id = ?`,
      [params.fileId, params.tenantId]
    );
    removeMediaVariantsFromDisk(this.ctx, params.tenantId, params.fileId);

    return { deleted: true, item: existing };
  }
}
