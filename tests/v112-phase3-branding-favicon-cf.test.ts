import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  convertAndStoreFaviconVariants,
  FAVICON_SIZES,
  readFaviconVariant,
} from '../src/enterprise/favicon-service.js';
import { createAppPaths } from '../src/core/paths.js';

function buildComplexSvg133Kb(): Buffer {
  // Construct a valid 1080x1080 SVG with 381 vector paths (~133 KB) matching the HAR scenario
  const header = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1080" width="1080" height="1080"><rect width="1080" height="1080" fill="#ff6b00"/>`;
  const footer = `</svg>`;
  const paths: string[] = [];
  for (let i = 0; i < 381; i++) {
    const x = (i * 29) % 900;
    const y = (i * 43) % 900;
    const pad = 'M' + `${x},${y} C${x + 10},${y + 20} ${x + 30},${y + 10} ${x + 40},${y + 40} `.repeat(8) + 'Z';
    paths.push(`<path d="${pad}" fill="#ffffff" fill-opacity="0.85"/>`);
  }
  return Buffer.from(header + paths.join('') + footer, 'utf8');
}

test('Phase 3 (FE-FAV-01): 1080x1080 381-path ~133KB SVG favicon converts to all 8 PNG sizes with PNG magic bytes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p3-fav-'));
  const paths = createAppPaths({ appRoot: tmpDir, releaseDir: process.cwd() });
  const ctx = { paths } as never;
  try {
    const svgBuf = buildComplexSvg133Kb();
    assert.ok(svgBuf.length > 100_000, `Expected >100KB SVG, got ${svgBuf.length}`);

    const res = await convertAndStoreFaviconVariants({
      ctx,
      tenantId: 'tn_p3_test',
      fileId: 'fav_complex_001',
      buffer: svgBuf,
      mimeType: 'image/svg+xml',
      fitMode: 'contain',
    });

    assert.equal(res.format, 'png');
    assert.deepEqual([...res.sizes], [16, 32, 48, 64, 128, 180, 192, 512]);
    assert.deepEqual([...FAVICON_SIZES], [16, 32, 48, 64, 128, 180, 192, 512]);

    for (const size of FAVICON_SIZES) {
      const variant = readFaviconVariant(ctx, 'tn_p3_test', 'fav_complex_001', size);
      assert.ok(variant, `Missing ${size}px variant`);
      assert.equal(variant.mimeType, 'image/png');
      assert.equal(variant.buffer[0], 0x89);
      assert.equal(variant.buffer[1], 0x50);
      assert.equal(variant.buffer[2], 0x4e);
      assert.equal(variant.buffer[3], 0x47);
      assert.ok(variant.buffer.length < svgBuf.length, `${size}px variant must be smaller than original SVG`);
    }

    const v32 = readFaviconVariant(ctx, 'tn_p3_test', 'fav_complex_001', 32)!;
    assert.ok(v32.buffer.length < 4096, `Expected 32px PNG < 4KB, got ${v32.buffer.length} bytes`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 3 (Cloudflare & Branding): base.njk adds data-cfasync="false" before src, uses favicon_ref & has zero external logo URLs', () => {
  const baseNjk = fs.readFileSync(path.join(process.cwd(), 'views/layouts/base.njk'), 'utf8');
  assert.match(baseNjk, /<script data-cfasync="false" src="\{\{ cmsAsset\('js\/htmx\.min\.js'\) \}\}" defer><\/script>/);
  assert.match(baseNjk, /<script data-cfasync="false" src="\{\{ cmsAsset\('js\/cms\.js'\) \}\}" defer><\/script>/);
  assert.match(baseNjk, /<script data-cfasync="false" src="\{\{ cmsAsset\('js\/alpine\.min\.js'\) \}\}" defer><\/script>/);
  assert.match(baseNjk, /activeBranding\.favicon_ref/);
  assert.doesNotMatch(baseNjk, /images\.baskethunt\.com/);
});
