/**
 * Generates the single clean production installation package:
 *   artifacts/baskethunt-cms-1.0.0.zip
 *
 * Strictly excludes:
 *   - Development signing private keys
 *   - Test update ZIPs
 *   - Test databases & private runtime data
 *   - Development files, tests, tools, and debug artifacts
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ZipArchive } from 'archiver';

const ROOT = process.cwd();
const ARTIFACTS_DIR = path.join(ROOT, 'artifacts');

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

async function buildProductionInstallZip(): Promise<string> {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

  // Remove any stale test update ZIPs from artifacts/
  for (const entry of fs.readdirSync(ARTIFACTS_DIR)) {
    if (entry.endsWith('.zip') && entry !== 'baskethunt-cms-1.0.0.zip') {
      fs.rmSync(path.join(ARTIFACTS_DIR, entry), { force: true });
    }
  }

  const outPath = path.join(ARTIFACTS_DIR, 'baskethunt-cms-1.0.0.zip');

  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(outPath, { mode: 0o644 });
    const archive = new ZipArchive({ zlib: { level: 9 } });
    out.on('close', () => resolve());
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);

    const files = ['app.cjs', 'package.json', '.env.example', 'README.md'];
    for (const f of files) {
      const full = path.join(ROOT, f);
      if (fs.existsSync(full)) archive.file(full, { name: f });
    }

    if (fs.existsSync(path.join(ROOT, 'bootstrap'))) {
      archive.directory(path.join(ROOT, 'bootstrap'), 'bootstrap');
    }
    if (fs.existsSync(path.join(ROOT, 'dist'))) {
      archive.glob('**/*', {
        cwd: path.join(ROOT, 'dist'),
        ignore: ['public/assets/aistudio/**'],
        nodir: true,
      }, { prefix: 'dist' });
    }
    if (fs.existsSync(path.join(ROOT, 'views'))) {
      archive.directory(path.join(ROOT, 'views'), 'views');
    }
    if (fs.existsSync(path.join(ROOT, 'public'))) {
      archive.glob('**/*', {
        cwd: path.join(ROOT, 'public'),
        ignore: ['assets/aistudio/**'],
        nodir: true,
      }, { prefix: 'public' });
    }
    if (fs.existsSync(path.join(ROOT, 'docs'))) {
      archive.directory(path.join(ROOT, 'docs'), 'docs');
    }

    void archive.finalize();
  });

  return outPath;
}

async function run() {
  const installZip = await buildProductionInstallZip();
  const size = fs.statSync(installZip).size;
  const sha256 = sha256File(installZip);
  console.log(`Built clean production package: ${installZip}`);
  console.log(`Size: ${size} bytes`);
  console.log(`SHA-256: ${sha256}`);
}

run().catch((err) => {
  console.error('[release-artifacts] Failed:', err);
  process.exit(1);
});
