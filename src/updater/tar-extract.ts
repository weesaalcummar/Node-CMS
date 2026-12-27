import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import tarStream from 'tar-stream';
import {
  MAX_ARCHIVE_FILES,
  MAX_COMPRESSION_RATIO,
  MAX_EXTRACTED_SIZE_BYTES,
  MAX_UPLOAD_SIZE_BYTES,
} from '../core/constants.js';
import { UpdateError } from '../core/errors.js';
import { resolveConfinedPath } from '../utilities/fs-safe.js';

export interface SecureTarExtractOptions {
  stripComponents?: number;
  maxArchiveBytes?: number;
  maxExtractedBytes?: number;
  maxFiles?: number;
  maxCompressionRatio?: number;
}

const DISALLOWED_ENTRY_TYPES = new Set([
  'symlink',
  'link',
  'character-device',
  'block-device',
  'fifo',
]);

/**
 * Validates a tar entry path and strips leading directory components safely.
 * Rejects absolute paths, null bytes, backslashes, and path traversal segments.
 */
function sanitizeTarEntryPath(rawName: string, stripComponents: number): string | null {
  if (!rawName || rawName.includes('\0') || rawName.includes('\\')) {
    throw new UpdateError(`Unsafe archive path "${rawName}" rejected.`, 'archive-extraction');
  }
  if (rawName.startsWith('/')) {
    throw new UpdateError(`Absolute archive path "${rawName}" rejected.`, 'archive-extraction');
  }

  let normalized = rawName;
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  const parts = normalized.split('/').filter((seg, idx, arr) => {
    if (seg === '' && idx === arr.length - 1) return false;
    return true;
  });

  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new UpdateError(`Unsafe archive path traversal "${rawName}" rejected.`, 'archive-extraction');
    }
  }

  const stripped = parts.slice(stripComponents);
  if (stripped.length === 0) {
    return null;
  }
  return stripped.join('/');
}

/**
 * Pure-Node, streaming `.tar.gz` extractor without any external `tar` binary.
 * Enforces path confinement, symlink/hardlink rejection, file count caps,
 * extracted byte caps, and decompression-bomb ratio limits.
 */
export async function extractTarGzSecure(
  archivePath: string,
  destDir: string,
  options: SecureTarExtractOptions = {}
): Promise<{ filesExtracted: number; bytesExtracted: number }> {
  const stripComponents = options.stripComponents ?? 1;
  const maxArchiveBytes = options.maxArchiveBytes ?? MAX_UPLOAD_SIZE_BYTES;
  const maxExtractedBytes = options.maxExtractedBytes ?? MAX_EXTRACTED_SIZE_BYTES;
  const maxFiles = options.maxFiles ?? MAX_ARCHIVE_FILES;
  const maxRatio = options.maxCompressionRatio ?? MAX_COMPRESSION_RATIO;

  const stat = fs.statSync(archivePath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new UpdateError('Downloaded update archive is empty or missing.', 'archive-extraction');
  }
  if (stat.size > maxArchiveBytes) {
    throw new UpdateError(
      `Downloaded archive exceeds maximum allowed size (${maxArchiveBytes} bytes).`,
      'archive-extraction'
    );
  }

  fs.mkdirSync(destDir, { recursive: true });

  let uncompressedBytes = 0;
  let filesExtracted = 0;
  const compressedBytes = stat.size;

  const bombGuard = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      uncompressedBytes += chunk.length;
      if (uncompressedBytes > maxExtractedBytes) {
        callback(
          new UpdateError(
            `Extracted archive exceeds maximum allowed size (${maxExtractedBytes} bytes).`,
            'archive-extraction'
          )
        );
        return;
      }
      if (uncompressedBytes > 10 * 1024 * 1024 && uncompressedBytes / compressedBytes > maxRatio) {
        callback(
          new UpdateError(
            'Archive compression ratio exceeds safe threshold (decompression bomb rejected).',
            'archive-extraction'
          )
        );
        return;
      }
      callback(null, chunk);
    },
  });

  const extractor = tarStream.extract();

  extractor.on('entry', (header, stream, next) => {
    const fail = (err: unknown) => {
      stream.resume();
      next(err instanceof Error ? err : new UpdateError(String(err), 'archive-extraction'));
    };

    try {
      if (DISALLOWED_ENTRY_TYPES.has(header.type || '')) {
        fail(
          new UpdateError(
            `Unsafe archive entry type "${header.type}" rejected for "${header.name}".`,
            'archive-extraction'
          )
        );
        return;
      }

      filesExtracted += 1;
      if (filesExtracted > maxFiles) {
        fail(
          new UpdateError(
            `Archive exceeds maximum allowed entry count (${maxFiles}).`,
            'archive-extraction'
          )
        );
        return;
      }

      const relPath = sanitizeTarEntryPath(header.name, stripComponents);
      if (!relPath) {
        stream.resume();
        next();
        return;
      }

      const targetPath = resolveConfinedPath(destDir, relPath);

      if (header.type === 'directory') {
        fs.mkdirSync(targetPath, { recursive: true });
        stream.resume();
        next();
        return;
      }

      if (header.type === 'file') {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        const mode = typeof header.mode === 'number' ? header.mode & 0o777 : 0o644;
        const out = fs.createWriteStream(targetPath, { mode: mode || 0o644 });
        out.on('error', (err) => fail(err));
        out.on('finish', () => next());
        stream.on('error', (err) => fail(err));
        stream.pipe(out);
        return;
      }

      // Skip any non-filesystem metadata entry safely
      stream.resume();
      next();
    } catch (err) {
      fail(err);
    }
  });

  try {
    await pipeline(fs.createReadStream(archivePath), zlib.createGunzip(), bombGuard, extractor);
  } catch (err) {
    if (err instanceof UpdateError) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new UpdateError(`Failed to extract update archive: ${msg}`, 'archive-extraction');
  }

  return { filesExtracted, bytesExtracted: uncompressedBytes };
}
