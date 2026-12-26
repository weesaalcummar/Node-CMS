import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
}

// Ensure local frontend libraries (zero CDN dependency)
const htmxSrc = path.join(root, 'node_modules', 'htmx.org', 'dist', 'htmx.min.js');
const alpineSrc = path.join(root, 'node_modules', 'alpinejs', 'dist', 'cdn.min.js');
const publicJsDir = path.join(root, 'public', 'assets', 'js');
fs.mkdirSync(publicJsDir, { recursive: true });

if (fs.existsSync(htmxSrc)) {
  fs.copyFileSync(htmxSrc, path.join(publicJsDir, 'htmx.min.js'));
}
if (fs.existsSync(alpineSrc)) {
  fs.copyFileSync(alpineSrc, path.join(publicJsDir, 'alpine.min.js'));
}

// Ensure private runtime directories exist
for (const dir of ['config', 'storage', 'logs', 'backups', 'updates', 'temporary', 'migrations', 'update-state']) {
  fs.mkdirSync(path.join(root, 'private', dir), { recursive: true, mode: 0o750 });
}

// Copy templates & public assets into dist/ for standalone production bundle
copyDir(path.join(root, 'views'), path.join(root, 'dist', 'views'));
copyDir(path.join(root, 'public'), path.join(root, 'dist', 'public'));

console.log('[copy-assets] Synced local HTMX/Alpine JS, private runtime directories, and dist/ assets.');
