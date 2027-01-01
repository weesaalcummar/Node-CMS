import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('upload widget CSS has single authoritative .bh-dropzone rule and enforces flex containment', () => {
  const css = fs.readFileSync(path.join(process.cwd(), 'public/assets/css/baskethunt.css'), 'utf8');
  const dropzoneDefs = css.match(/^\.bh-dropzone\s*\{/gm) || [];
  assert.equal(dropzoneDefs.length, 1, 'Expected exactly one .bh-dropzone definition (no duplicate conflicting block)');

  assert.match(css, /\.bh-dropzone\.has-file\s*\{[^}]*align-items:\s*stretch;/s);
  assert.match(css, /\.bh-dropzone-selected\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;/s);
  assert.match(css, /\.bh-dropzone-filemeta\s*\{[^}]*flex:\s*1\s+1\s+0%;[^}]*min-width:\s*0;/s);
  assert.match(css, /\.bh-dropzone-filename-base\s*\{[^}]*text-overflow:\s*ellipsis;/s);
  assert.match(css, /\.bh-dropzone-filename-ext\s*\{[^}]*flex:\s*0\s+0\s+auto;/s);
  assert.match(css, /@media\s*\(max-width:\s*520px\)/);
  assert.match(css, /\.bh-dropzone-file\s*\.mono\s*\{[^}]*text-overflow:\s*ellipsis;/s);
});

test('upload-dropzone.njk preserves file extension, exposes full filename tooltip, and groups actions', () => {
  const njk = fs.readFileSync(path.join(process.cwd(), 'views/components/upload-dropzone.njk'), 'utf8');
  assert.equal(njk.includes(':title="fileName"'), true);
  assert.equal(njk.includes('bh-dropzone-filename-base'), true);
  assert.equal(njk.includes('bh-dropzone-filename-ext'), true);
  assert.equal(njk.includes('bh-dropzone-actions'), true);
});

test('cms.js splits fileName into fileBase and fileExt cleanly', () => {
  const js = fs.readFileSync(path.join(process.cwd(), 'public/assets/js/cms.js'), 'utf8');
  assert.equal(js.includes('fileBase'), true);
  assert.equal(js.includes('fileExt'), true);
});

test('plugin and updater dropzones include full-filename title and truncation constraints', () => {
  const plugins = fs.readFileSync(path.join(process.cwd(), 'views/enterprise/plugins.njk'), 'utf8');
  const updates = fs.readFileSync(path.join(process.cwd(), 'views/updates/index.njk'), 'utf8');
  assert.equal(plugins.includes('class="bh-dropzone-file" x-show="fileName" x-cloak :title="fileName"'), true);
  assert.equal(updates.includes(':title="selectedFile"'), true);
});
