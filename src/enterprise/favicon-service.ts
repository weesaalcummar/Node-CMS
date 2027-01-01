import fs from 'node:fs';
import path from 'node:path';
import type { AppContext } from '../core/app-context.js';
import { sanitizeSvgContent } from './media-service.js';

export const FAVICON_SIZES = [16, 32, 48, 64, 128, 180, 192, 512] as const;
export type FaviconSize = (typeof FAVICON_SIZES)[number];
export type FaviconFitMode = 'contain' | 'cover';

const MAX_FAVICON_INPUT_PIXELS = 4096 * 4096;
const MAX_FAVICON_BYTES = 2 * 1024 * 1024;

function faviconsTenantRoot(ctx: AppContext, tenantId: string): string {
  const root = path.resolve(ctx.paths.storageDir, 'favicons');
  const dir = path.resolve(root, tenantId);
  if (!dir.startsWith(root + path.sep)) {
    throw new Error('Unsafe favicon tenant path rejected.');
  }
  return dir;
}

function isValidIcoBuffer(buf: Buffer): boolean {
  if (buf.length < 6) return false;
  // ICO magic: reserved=0, type=1, count>=1
  return buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1 && buf.readUInt16LE(4) >= 1;
}

function extractPngFromIco(buf: Buffer): Buffer | null {
  if (!isValidIcoBuffer(buf)) return null;
  const count = buf.readUInt16LE(4);
  let bestPng: Buffer | null = null;
  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16;
    if (entryOffset + 16 > buf.length) break;
    const size = buf.readUInt32LE(entryOffset + 8);
    const offset = buf.readUInt32LE(entryOffset + 12);
    if (offset + size > buf.length || size < 8) continue;
    const slice = buf.subarray(offset, offset + size);
    if (slice[0] === 0x89 && slice[1] === 0x50 && slice[2] === 0x4e && slice[3] === 0x47) {
      if (!bestPng || slice.length > bestPng.length) {
        bestPng = slice;
      }
    }
  }
  return bestPng;
}

/**
 * Validates and converts an uploaded favicon image (JPG, JPEG, PNG, WEBP, ICO, SVG)
 * into optimized PNG variants (16, 32, 48, 180, 192, 512) atomically.
 * Preserves any previous working favicon if validation or conversion fails.
 */
export async function convertAndStoreFaviconVariants(params: {
  ctx: AppContext;
  tenantId: string;
  fileId: string;
  buffer: Buffer;
  mimeType: string;
  fitMode?: FaviconFitMode;
}): Promise<{ fileId: string; sizes: readonly FaviconSize[]; format: 'png' | 'ico' }> {
  const { ctx, tenantId, fileId, buffer, mimeType } = params;
  const fitMode: FaviconFitMode = params.fitMode === 'cover' ? 'cover' : 'contain';

  if (!buffer || buffer.length === 0) {
    throw new Error('Favicon file is empty.');
  }
  if (buffer.length > MAX_FAVICON_BYTES) {
    throw new Error('Favicon file exceeds 2 MB maximum limit.');
  }

  const m = (mimeType || '').toLowerCase();
  let sourceForSharp: Buffer | null = null;

  if (m === 'image/svg+xml') {
    const svgCheck = sanitizeSvgContent(buffer);
    if (!svgCheck.ok) throw new Error(svgCheck.reason);
    sourceForSharp = buffer;
  } else if (m === 'image/x-icon' || m === 'image/vnd.microsoft.icon') {
    if (!isValidIcoBuffer(buffer)) {
      throw new Error('Invalid or corrupted ICO file.');
    }
    sourceForSharp = extractPngFromIco(buffer);
  } else {
    sourceForSharp = buffer;
  }

  const tenantRoot = faviconsTenantRoot(ctx, tenantId);
  fs.mkdirSync(tenantRoot, { recursive: true, mode: 0o750 });
  const tempDir = path.resolve(tenantRoot, `.tmp_${fileId}_${Date.now()}`);
  const finalDir = path.resolve(tenantRoot, fileId);
  if (!tempDir.startsWith(tenantRoot + path.sep) || !finalDir.startsWith(tenantRoot + path.sep)) {
    throw new Error('Unsafe favicon variant directory.');
  }

  fs.mkdirSync(tempDir, { recursive: true, mode: 0o750 });

  try {
    if (sourceForSharp) {
      const { default: sharp } = await import('sharp');
      const probe = sharp(sourceForSharp, {
        limitInputPixels: MAX_FAVICON_INPUT_PIXELS,
        failOn: 'error',
      });
      const meta = await probe.metadata();
      if (!meta.width || !meta.height || meta.width <= 0 || meta.height <= 0) {
        throw new Error('Unable to read image dimensions; file may be corrupted.');
      }

      for (const size of FAVICON_SIZES) {
        const outBuf = await sharp(sourceForSharp, {
          limitInputPixels: MAX_FAVICON_INPUT_PIXELS,
          failOn: 'error',
        })
          .rotate()
          .resize(size, size, {
            fit: fitMode,
            background: { r: 0, g: 0, b: 0, alpha: 0 },
          })
          .png({ compressionLevel: 9 })
          .toBuffer();

        fs.writeFileSync(path.join(tempDir, `${size}.png`), outBuf, { mode: 0o640 });
      }
    } else {
      // Raw BMP-only ICO fallback
      fs.writeFileSync(path.join(tempDir, 'favicon.ico'), buffer, { mode: 0o640 });
    }

    if (fs.existsSync(finalDir)) {
      fs.rmSync(finalDir, { recursive: true, force: true });
    }
    fs.renameSync(tempDir, finalDir);
    cleanupTenantFavicons(ctx, tenantId, fileId);

    return {
      fileId,
      sizes: FAVICON_SIZES,
      format: sourceForSharp ? 'png' : 'ico',
    };
  } catch (err) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error(
      `Favicon conversion failed: ${err instanceof Error ? err.message : 'invalid image content'}`
    );
  }
}

export function cleanupTenantFavicons(ctx: AppContext, tenantId: string, keepFileId?: string): void {
  const tenantRoot = faviconsTenantRoot(ctx, tenantId);
  if (!fs.existsSync(tenantRoot)) return;
  for (const entry of fs.readdirSync(tenantRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (keepFileId && entry.name === keepFileId) continue;
    const full = path.resolve(tenantRoot, entry.name);
    if (full.startsWith(tenantRoot + path.sep)) {
      fs.rmSync(full, { recursive: true, force: true });
    }
  }
}

export function readFaviconVariant(
  ctx: AppContext,
  tenantId: string,
  fileId: string,
  requestedSize?: number
): { buffer: Buffer; mimeType: string } | null {
  if (!fileId) return null;
  const tenantRoot = faviconsTenantRoot(ctx, tenantId);
  const dir = path.resolve(tenantRoot, path.basename(fileId));
  if (!dir.startsWith(tenantRoot + path.sep) || !fs.existsSync(dir)) return null;

  const size = FAVICON_SIZES.includes(requestedSize as FaviconSize) ? (requestedSize as FaviconSize) : 32;
  const pngPath = path.join(dir, `${size}.png`);
  if (fs.existsSync(pngPath)) {
    return { buffer: fs.readFileSync(pngPath), mimeType: 'image/png' };
  }
  const icoPath = path.join(dir, 'favicon.ico');
  if (fs.existsSync(icoPath)) {
    return { buffer: fs.readFileSync(icoPath), mimeType: 'image/x-icon' };
  }
  return null;
}
