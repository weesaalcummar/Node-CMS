import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../core/app-context.js';
import { getMediaOptimizationPolicy, type MediaOptimizationPolicy } from './media-metadata.js';

export type ImageVariantKey =
  | 'avatar_40'
  | 'avatar_80'
  | 'avatar_160'
  | 'avatar_320'
  | 'thumb_150'
  | 'grid_320'
  | 'med_640'
  | 'lg_1280'
  | 'web_480'
  | 'web_768'
  | 'web_1024'
  | 'web_1536'
  | 'web_1920'
  | 'header_logo'
  | 'collapse_logo';

interface VariantSpec {
  key: ImageVariantKey;
  width: number;
  height?: number;
  fit: 'cover' | 'inside' | 'contain';
}

export const VARIANT_SPECS: Record<ImageVariantKey, VariantSpec> = {
  avatar_40: { key: 'avatar_40', width: 40, height: 40, fit: 'cover' },
  avatar_80: { key: 'avatar_80', width: 80, height: 80, fit: 'cover' },
  avatar_160: { key: 'avatar_160', width: 160, height: 160, fit: 'cover' },
  avatar_320: { key: 'avatar_320', width: 320, height: 320, fit: 'cover' },
  thumb_150: { key: 'thumb_150', width: 150, fit: 'inside' },
  grid_320: { key: 'grid_320', width: 320, fit: 'inside' },
  med_640: { key: 'med_640', width: 640, fit: 'inside' },
  lg_1280: { key: 'lg_1280', width: 1280, fit: 'inside' },
  web_480: { key: 'web_480', width: 480, fit: 'inside' },
  web_768: { key: 'web_768', width: 768, fit: 'inside' },
  web_1024: { key: 'web_1024', width: 1024, fit: 'inside' },
  web_1536: { key: 'web_1536', width: 1536, fit: 'inside' },
  web_1920: { key: 'web_1920', width: 1920, fit: 'inside' },
  header_logo: { key: 'header_logo', width: 360, height: 120, fit: 'inside' },
  collapse_logo: { key: 'collapse_logo', width: 64, height: 64, fit: 'contain' },
};

export interface StoredVariantInfo {
  key: ImageVariantKey;
  width: number;
  height: number;
  bytes: number;
  mime: string;
  filename: string;
  etag: string;
}

export interface MediaDerivativesMetadata {
  status: 'optimized' | 'processing' | 'failed' | 'original_only';
  originalBytes: number;
  optimizedTotalBytes: number;
  primaryOptimizedBytes: number;
  savingsPercent: number;
  variants: Partial<Record<ImageVariantKey, StoredVariantInfo>>;
  updatedAt: string;
  error?: string;
  failedChecksum?: string;
}

const NON_RASTER_OPTIMIZABLE_MIMES = new Set([
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

const MAX_INPUT_PIXELS = 8192 * 8192;

// Bounded background queue & deduplication
const inFlightByFile = new Map<string, Promise<MediaDerivativesMetadata | null>>();
let activeWorkers = 0;
const MAX_CONCURRENT_WORKERS = 2;
const pendingQueue: Array<() => void> = [];
let regenCancelRequested = false;

function acquireWorkerSlot(): Promise<void> {
  if (activeWorkers < MAX_CONCURRENT_WORKERS) {
    activeWorkers++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    pendingQueue.push(() => {
      activeWorkers++;
      resolve();
    });
  });
}

function releaseWorkerSlot(): void {
  activeWorkers = Math.max(0, activeWorkers - 1);
  const next = pendingQueue.shift();
  if (next) next();
}

export function isOptimizableRasterMime(mimeType: string): boolean {
  const m = (mimeType || '').toLowerCase().split(';')[0]!.trim();
  return m.startsWith('image/') && !NON_RASTER_OPTIMIZABLE_MIMES.has(m);
}

export function getVariantKeysForContext(sourceContext: string): ImageVariantKey[] {
  switch (sourceContext) {
    case 'avatar':
      return ['avatar_40', 'avatar_80', 'avatar_160', 'avatar_320'];
    case 'branding':
      return ['header_logo', 'collapse_logo', 'thumb_150', 'grid_320'];
    default:
      return ['thumb_150', 'grid_320', 'med_640', 'lg_1280', 'web_480', 'web_768', 'web_1024', 'web_1536', 'web_1920'];
  }
}

export function isValidVariantKey(raw: string): raw is ImageVariantKey {
  return Object.prototype.hasOwnProperty.call(VARIANT_SPECS, raw);
}

export function variantDirForFile(ctx: AppContext, tenantId: string, fileId: string): string {
  const root = path.resolve(ctx.paths.storageDir, 'media-variants');
  const tenantDir = path.resolve(root, tenantId);
  if (!tenantDir.startsWith(root + path.sep)) {
    throw new Error('Unsafe variant tenant path rejected.');
  }
  const fileDir = path.resolve(tenantDir, fileId);
  if (!fileDir.startsWith(tenantDir + path.sep)) {
    throw new Error('Unsafe variant file path rejected.');
  }
  return fileDir;
}

export function removeMediaVariantsFromDisk(ctx: AppContext, tenantId: string, fileId: string): void {
  try {
    const dir = variantDirForFile(ctx, tenantId, fileId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup failures
  }
}

export function parseDerivativesJson(raw: string | null | undefined): MediaDerivativesMetadata | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MediaDerivativesMetadata>;
    if (!parsed || typeof parsed !== 'object' || !parsed.status) return null;
    return {
      status: parsed.status,
      originalBytes: Number(parsed.originalBytes || 0),
      optimizedTotalBytes: Number(parsed.optimizedTotalBytes || 0),
      primaryOptimizedBytes: Number(parsed.primaryOptimizedBytes || 0),
      savingsPercent: Number(parsed.savingsPercent || 0),
      variants: (parsed.variants && typeof parsed.variants === 'object' && !Array.isArray(parsed.variants)
        ? parsed.variants
        : {}) as Partial<Record<ImageVariantKey, StoredVariantInfo>>,
      updatedAt: String(parsed.updatedAt || ''),
      error: parsed.error,
      failedChecksum: parsed.failedChecksum,
    };
  } catch {
    return null;
  }
}

async function generateSingleVariantBuffer(
  sourceBuffer: Buffer,
  spec: VariantSpec,
  policy: MediaOptimizationPolicy,
  fallbackMime: string
): Promise<{ buffer: Buffer; mime: string; ext: string; width: number; height: number }> {
  const { default: sharp } = await import('sharp');
  const base = sharp(sourceBuffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).rotate();
  const meta = await base.metadata();
  if (!meta.width || !meta.height) {
    throw new Error('Unable to read image dimensions.');
  }

  let pipeline = sharp(sourceBuffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).rotate();
  if (spec.fit === 'cover' && spec.height) {
    pipeline = pipeline.resize({
      width: spec.width,
      height: spec.height,
      fit: 'cover',
      position: 'attention',
      withoutEnlargement: true,
    });
  } else if (spec.fit === 'contain' && spec.height) {
    pipeline = pipeline.resize({
      width: spec.width,
      height: spec.height,
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
      withoutEnlargement: true,
    });
  } else {
    pipeline = pipeline.resize({
      width: spec.width,
      height: spec.height,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  const quality = Math.min(95, Math.max(50, Number(policy.compressionQuality || 82)));
  if (policy.webpEnabled) {
    const out = await pipeline.webp({ quality, effort: 4 }).toBuffer({ resolveWithObject: true });
    return {
      buffer: out.data,
      mime: 'image/webp',
      ext: '.webp',
      width: out.info.width,
      height: out.info.height,
    };
  }

  if (fallbackMime === 'image/png') {
    const out = await pipeline.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer({ resolveWithObject: true });
    return {
      buffer: out.data,
      mime: 'image/png',
      ext: '.png',
      width: out.info.width,
      height: out.info.height,
    };
  }

  const out = await pipeline.jpeg({ quality, mozjpeg: true }).toBuffer({ resolveWithObject: true });
  return {
    buffer: out.data,
    mime: 'image/jpeg',
    ext: '.jpg',
    width: out.info.width,
    height: out.info.height,
  };
}

/**
 * Generates all applicable optimized variants for an image media item in-place
 * under storage/media-variants/<tenantId>/<fileId>/ and records metrics in media_assets.
 * Deduplicates concurrent jobs for the same fileId.
 */
export async function optimizeMediaItem(
  ctx: AppContext,
  fileId: string,
  tenantId: string,
  options: { onlyVariant?: ImageVariantKey; force?: boolean } = {}
): Promise<MediaDerivativesMetadata | null> {
  const dedupeKey = `${tenantId}:${fileId}`;
  const existingJob = inFlightByFile.get(dedupeKey);
  if (existingJob) {
    const awaited = await existingJob;
    if (!options.onlyVariant || awaited?.variants?.[options.onlyVariant]) {
      return awaited;
    }
    // Waiters needing a missing variant or full set will re-enter cleanly once active job finishes
    const afterWait = inFlightByFile.get(dedupeKey);
    if (afterWait) return afterWait;
  }

  const job = (async (): Promise<MediaDerivativesMetadata | null> => {
    await acquireWorkerSlot();
    try {
      const item = await ctx.media.getMediaItem(fileId, tenantId);
      if (!item || !item.isImage) return null;

      const now = new Date().toISOString();
      if (!isOptimizableRasterMime(item.mime_type)) {
        const meta: MediaDerivativesMetadata = {
          status: 'original_only',
          originalBytes: item.size_bytes,
          optimizedTotalBytes: item.size_bytes,
          primaryOptimizedBytes: item.size_bytes,
          savingsPercent: 0,
          variants: {},
          updatedAt: now,
        };
        await persistDerivativesMeta(ctx, fileId, tenantId, item.app_id, item.original_name, meta);
        return meta;
      }

      const policy = await getMediaOptimizationPolicy(ctx);
      if (!policy.thumbnailEnabled && !options.onlyVariant) {
        const meta: MediaDerivativesMetadata = {
          status: 'original_only',
          originalBytes: item.size_bytes,
          optimizedTotalBytes: item.size_bytes,
          primaryOptimizedBytes: item.size_bytes,
          savingsPercent: 0,
          variants: {},
          updatedAt: now,
        };
        await persistDerivativesMeta(ctx, fileId, tenantId, item.app_id, item.original_name, meta);
        return meta;
      }

      const db = ctx.dbManager.get();
      const maRes = await db.query<{ derivatives_json: string | null }>(
        `SELECT derivatives_json FROM ${db.table('media_assets')} WHERE file_id = ? AND tenant_id = ? LIMIT 1`,
        [fileId, tenantId]
      );
      const prevMeta = options.force ? null : parseDerivativesJson(maRes.rows[0]?.derivatives_json);
      if (!options.force && prevMeta?.status === 'failed' && prevMeta.failedChecksum === item.checksum_sha256) {
        return prevMeta;
      }

      const original = await ctx.media.readMediaBytes(item);
      if (!original || !original.buffer || original.buffer.length === 0) {
        throw new Error('Original image bytes unavailable.');
      }

      const dir = variantDirForFile(ctx, tenantId, fileId);
      if (options.force) {
        removeMediaVariantsFromDisk(ctx, tenantId, fileId);
      }
      await fs.promises.mkdir(dir, { recursive: true, mode: 0o750 });
      const variants: Partial<Record<ImageVariantKey, StoredVariantInfo>> = { ...(prevMeta?.variants || {}) };

      const keysToBuild: ImageVariantKey[] = options.onlyVariant
        ? [options.onlyVariant]
        : getVariantKeysForContext(item.source_context);

      for (const key of keysToBuild) {
        const spec = VARIANT_SPECS[key];
        const existingInfo = variants[key];
        if (!options.force && existingInfo) {
          try {
            await fs.promises.access(path.join(dir, existingInfo.filename));
            continue;
          } catch {
            // variant missing on disk, regenerate it
          }
        }
        const rendered = await generateSingleVariantBuffer(original.buffer, spec, policy, item.mime_type);
        const filename = `${key}${rendered.ext}`;
        const outPath = path.resolve(dir, filename);
        if (!outPath.startsWith(dir + path.sep)) {
          throw new Error('Unsafe variant output path rejected.');
        }
        await fs.promises.writeFile(outPath, rendered.buffer, { mode: 0o640 });
        const etag = crypto.createHash('sha256').update(rendered.buffer).digest('hex').slice(0, 16);
        variants[key] = {
          key,
          width: rendered.width,
          height: rendered.height,
          bytes: rendered.buffer.length,
          mime: rendered.mime,
          filename,
          etag,
        };
      }

      const variantList = Object.values(variants).filter((v): v is StoredVariantInfo => Boolean(v));
      const optimizedTotalBytes = variantList.reduce((acc, v) => acc + v.bytes, 0);
      const primaryKey: ImageVariantKey =
        item.source_context === 'avatar'
          ? 'avatar_80'
          : item.source_context === 'branding'
            ? 'header_logo'
            : 'grid_320';
      const primaryVariant = variants[primaryKey] || variantList[0];
      const primaryOptimizedBytes = primaryVariant ? primaryVariant.bytes : item.size_bytes;
      const savingsPercent =
        item.size_bytes > 0
          ? Math.max(0, Math.round(((item.size_bytes - primaryOptimizedBytes) / item.size_bytes) * 1000) / 10)
          : 0;

      const finalMeta: MediaDerivativesMetadata = {
        status: 'optimized',
        originalBytes: item.size_bytes,
        optimizedTotalBytes,
        primaryOptimizedBytes,
        savingsPercent,
        variants,
        updatedAt: new Date().toISOString(),
      };
      await persistDerivativesMeta(ctx, fileId, tenantId, item.app_id, item.original_name, finalMeta);
      return finalMeta;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Image optimization failed';
      try {
        const item = await ctx.media.getMediaItem(fileId, tenantId);
        if (item) {
          const failMeta: MediaDerivativesMetadata = {
            status: 'failed',
            originalBytes: item.size_bytes,
            optimizedTotalBytes: item.size_bytes,
            primaryOptimizedBytes: item.size_bytes,
            savingsPercent: 0,
            variants: {},
            updatedAt: new Date().toISOString(),
            error: msg,
            failedChecksum: item.checksum_sha256,
          };
          await persistDerivativesMeta(ctx, fileId, tenantId, item.app_id, item.original_name, failMeta);
          return failMeta;
        }
      } catch {
        // ignore secondary error
      }
      return null;
    } finally {
      releaseWorkerSlot();
    }
  })();

  inFlightByFile.set(dedupeKey, job);
  try {
    return await job;
  } finally {
    if (inFlightByFile.get(dedupeKey) === job) {
      inFlightByFile.delete(dedupeKey);
    }
  }
}

async function persistDerivativesMeta(
  ctx: AppContext,
  fileId: string,
  tenantId: string,
  appId: string,
  originalName: string,
  meta: MediaDerivativesMetadata
): Promise<void> {
  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  const processingStatus =
    meta.status === 'optimized'
      ? 'optimized_webp_ready'
      : meta.status === 'failed'
        ? 'optimization_failed_fallback_original'
        : 'original_only';

  const existing = await db.query<{ media_id: string }>(
    `SELECT media_id FROM ${db.table('media_assets')} WHERE file_id = ? AND tenant_id = ? LIMIT 1`,
    [fileId, tenantId]
  );
  if (existing.rows[0]) {
    await db.query(
      `UPDATE ${db.table('media_assets')}
          SET processing_status = ?, derivatives_json = ?, updated_at = ?
        WHERE file_id = ? AND tenant_id = ?`,
      [processingStatus, JSON.stringify(meta), now, fileId, tenantId]
    );
  } else {
    const mediaId = `med_${crypto.randomBytes(6).toString('hex')}`;
    await db.query(
      `INSERT INTO ${db.table('media_assets')}
        (media_id, file_id, tenant_id, app_id, media_type, original_ref, processing_status, derivatives_json, processor_mode, updated_at)
       VALUES (?, ?, ?, ?, 'image', ?, ?, ?, 'local', ?)`,
      [mediaId, fileId, tenantId, appId, originalName, processingStatus, JSON.stringify(meta), now]
    );
  }
}

/**
 * Enqueues full background variant generation without blocking the caller.
 */
export function scheduleMediaOptimization(ctx: AppContext, fileId: string, tenantId: string): void {
  setImmediate(() => {
    void optimizeMediaItem(ctx, fileId, tenantId).catch(() => {});
  });
}

/**
 * Reads an optimized variant from disk, generating it on-demand (deduplicated) if missing,
 * and triggering background generation of sibling variants. Returns null on failure so caller
 * can safely fall back to the original image.
 */
export async function readOrGenerateVariant(
  ctx: AppContext,
  fileId: string,
  tenantId: string,
  variantKey: ImageVariantKey,
  mimeType: string
): Promise<{ buffer: Buffer; mimeType: string; etag: string } | null> {
  if (!isOptimizableRasterMime(mimeType)) return null;
  const dir = variantDirForFile(ctx, tenantId, fileId);
  const candidates = [`${variantKey}.webp`, `${variantKey}.jpg`, `${variantKey}.png`];
  for (const fname of candidates) {
    const full = path.resolve(dir, fname);
    if (!full.startsWith(dir + path.sep)) continue;
    try {
      const buf = await fs.promises.readFile(full);
      const mime = fname.endsWith('.webp') ? 'image/webp' : fname.endsWith('.png') ? 'image/png' : 'image/jpeg';
      const etag = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
      return { buffer: buf, mimeType: mime, etag };
    } catch {
      // not on disk yet
    }
  }

  // Generate requested variant on-demand (deduplicated per file) and schedule remaining variants in background
  const meta = await optimizeMediaItem(ctx, fileId, tenantId, { onlyVariant: variantKey });
  if (!meta || meta.status === 'failed') return null;
  scheduleMediaOptimization(ctx, fileId, tenantId);
  const info = meta.variants?.[variantKey];
  if (!info) return null;
  const full = path.resolve(dir, info.filename);
  if (!full.startsWith(dir + path.sep)) return null;
  try {
    const buf = await fs.promises.readFile(full);
    return {
      buffer: buf,
      mimeType: info.mime,
      etag: info.etag,
    };
  } catch {
    return null;
  }
}

export function requestRegenerationCancel(): void {
  regenCancelRequested = true;
}

export async function regenerateMissingVariants(
  ctx: AppContext,
  options: { tenantId?: string; batchSize?: number; force?: boolean; afterId?: number } = {}
): Promise<{ processed: number; optimized: number; failed: number; skipped: number; interrupted: boolean; nextCursorId: number }> {
  regenCancelRequested = false;
  const db = ctx.dbManager.get();
  const batchSize = Math.max(1, Math.min(50, options.batchSize ?? 10));

  let cursorId = Math.max(0, Math.trunc(Number(options.afterId || 0)));
  let processed = 0;
  let optimized = 0;
  let failed = 0;
  let skipped = 0;
  let interrupted = false;

  while (true) {
    if (regenCancelRequested) {
      interrupted = true;
      break;
    }

    const params: unknown[] = [cursorId];
    let sql = `
      SELECT sf.id, sf.file_id, sf.tenant_id, sf.mime_type, sf.source_context, sf.checksum_sha256, ma.derivatives_json
        FROM ${db.table('storage_files')} sf
        LEFT JOIN ${db.table('media_assets')} ma ON ma.file_id = sf.file_id AND ma.tenant_id = sf.tenant_id
       WHERE sf.category = 'image' AND sf.id > ?`;
    if (options.tenantId) {
      sql += ` AND sf.tenant_id = ?`;
      params.push(options.tenantId);
    }
    sql += ` ORDER BY sf.id ASC LIMIT ${batchSize}`;

    const res = await db.query<{
      id: number;
      file_id: string;
      tenant_id: string;
      mime_type: string;
      source_context: string;
      checksum_sha256: string;
      derivatives_json: string | null;
    }>(sql, params);

    if (res.rows.length === 0) break;

    for (const row of res.rows) {
      if (regenCancelRequested) {
        interrupted = true;
        break;
      }
      cursorId = Number(row.id);

      if (!isOptimizableRasterMime(row.mime_type)) {
        skipped++;
        continue;
      }

      const existing = parseDerivativesJson(row.derivatives_json);

      // Protect against repeated processing of permanently invalid images
      if (!options.force && existing?.status === 'failed' && existing.failedChecksum === row.checksum_sha256) {
        skipped++;
        continue;
      }

      // Check that ALL expected variants for this source_context exist in metadata & on disk
      if (!options.force && existing?.status === 'optimized') {
        const dir = variantDirForFile(ctx, row.tenant_id, row.file_id);
        const expectedKeys = getVariantKeysForContext(row.source_context || 'library');
        let allPresent = true;
        for (const k of expectedKeys) {
          const info = existing.variants[k];
          if (!info) {
            allPresent = false;
            break;
          }
          try {
            await fs.promises.access(path.join(dir, info.filename));
          } catch {
            allPresent = false;
            break;
          }
        }
        if (allPresent) {
          skipped++;
          continue;
        }
      }

      const result = await optimizeMediaItem(ctx, row.file_id, row.tenant_id, { force: options.force });
      processed++;
      if (result?.status === 'optimized') optimized++;
      else failed++;
    }

    if (interrupted) break;
    await new Promise((r) => setTimeout(r, 15));
  }

  return { processed, optimized, failed, skipped, interrupted, nextCursorId: cursorId };
}
