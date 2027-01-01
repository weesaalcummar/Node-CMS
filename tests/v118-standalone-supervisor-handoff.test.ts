import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('v1.1.18: standalone app.cjs resolves activeVersion pointers and delegates to supervisor.mjs', () => {
  const tpl = fs.readFileSync(path.join(process.cwd(), 'tools/bootstrap-installer/template.cjs'), 'utf8');
  assert.equal(tpl.includes('ptr.activeVersion || ptr.releaseId || ptr.version'), true);
  assert.equal(tpl.includes("path.join(release.releaseDir, 'bootstrap', 'supervisor.mjs')"), true);
  assert.equal(tpl.includes('sup.runSupervisor()'), true);
  assert.equal(tpl.includes('path.basename(releaseKey.trim())'), true);

  const maint = fs.readFileSync(path.join(process.cwd(), 'views/errors/maintenance.njk'), 'utf8');
  assert.equal(maint.includes('elapsed === 60'), true);
  assert.equal(maint.includes('elapsed === 120'), true);
  assert.equal(maint.includes('bh-maint-guidance'), true);
  assert.equal(maint.includes('bh-elapsed'), true);
  assert.equal(maint.includes("addEventListener('click'"), true);
});
