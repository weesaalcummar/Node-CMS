import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('Phase 4: Update Center, Plugin Center, and Media Library fixes are in place', () => {
  const css = fs.readFileSync(path.join(process.cwd(), 'public/assets/css/baskethunt.css'), 'utf8');
  assert.match(css, /\.bh-tabs-bar\s*\{[^}]*flex-wrap:\s*wrap;/s);

  const plugins = fs.readFileSync(path.join(process.cwd(), 'views/enterprise/plugins.njk'), 'utf8');
  assert.equal(plugins.includes(':disabled="!fileName"'), true);
  assert.equal(plugins.includes('No installed plugins match your current filter'), true);

  const updates = fs.readFileSync(path.join(process.cwd(), 'views/updates/index.njk'), 'utf8');
  assert.equal(updates.includes(':aria-selected="activeTab === \'overview\'"'), true);
  assert.equal(updates.includes(':aria-selected="activeTab === \'history\'"'), true);
  assert.equal(updates.includes(':aria-selected="activeTab === \'manual\'"'), true);
  assert.equal(updates.includes(':aria-selected="activeTab === \'diagnostics\'"'), true);
  assert.equal(updates.includes('Unknown</span>{% endif %}'), true);
  assert.equal(updates.includes('data-confirm-title="Delete Backup Snapshot"'), true);

  const js = fs.readFileSync(path.join(process.cwd(), 'public/assets/js/cms.js'), 'utf8');
  assert.equal(js.includes("u.searchParams.set('tab', val)"), true);

  const media = fs.readFileSync(path.join(process.cwd(), 'views/media/index.njk'), 'utf8');
  assert.equal(media.includes('data-fallback-src="/assets/img/brand/favicon-32.png"'), true);
  assert.equal(media.includes('object-fit:contain'), true);
  assert.equal(media.includes('No media files uploaded yet'), true);
});
