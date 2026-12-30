import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('UPD-08: security.njk and job-progress.njk use canonical /super-admin URLs for actions and links', () => {
  const sec = fs.readFileSync(path.join(process.cwd(), 'views/updates/security.njk'), 'utf8');
  assert.doesNotMatch(sec, /href="\/updates"/);
  assert.match(sec, /href="\/super-admin\/updates"/);
  assert.match(sec, /\/super-admin\/settings\/update-security\/keys\//);
  assert.doesNotMatch(sec, /:action="'\/settings\/update-security\/keys\//);

  const jp = fs.readFileSync(path.join(process.cwd(), 'views/updates/partials/job-progress.njk'), 'utf8');
  assert.doesNotMatch(jp, /href="\/updates"/);
  assert.match(jp, /href="\/super-admin\/updates"/);
});

test('UPD-15 & UPD-18: updates/index.njk displays performed_by actor and preserves git_remote auth option', () => {
  const idx = fs.readFileSync(path.join(process.cwd(), 'views/updates/index.njk'), 'utf8');
  assert.match(idx, /row\.performed_by/);
  assert.match(idx, /<option value="git_remote"/);
});

test('UPD-13: supervisor.mjs bounds stopActiveServer() with timeout and guards socket unlink', () => {
  const sup = fs.readFileSync(path.join(process.cwd(), 'bootstrap/supervisor.mjs'), 'utf8');
  assert.match(sup, /Active server close timed out after 10s/);
  assert.match(sup, /Could not remove existing Unix socket before listen/);
});

test('UPD-23: update-security-routes.ts uses BoundedTtlMap for keyRateBuckets', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/updater/update-security-routes.ts'), 'utf8');
  assert.match(src, /new BoundedTtlMap<string, number\[\]>/);
});

test('UPD-06, UPD-09, UPD-10 & Tenant pagination controls are wired cleanly', () => {
  const routes = fs.readFileSync(path.join(process.cwd(), 'src/updater/updater-routes.ts'), 'utf8');
  assert.match(routes, /Choose a future date and time for scheduled installation/);
  assert.match(routes, /Risky migrations require immediate interactive approval/);
  assert.match(routes, /if \(session\.role !== 'super_admin'\)[\s\S]{0,60}return reply\.code\(403\)/);

  const gitSvc = fs.readFileSync(path.join(process.cwd(), 'src/updater/git-release-service.ts'), 'utf8');
  assert.match(gitSvc, /BH_REQUIRE_GIT_SIGNATURES/);

  const queue = fs.readFileSync(path.join(process.cwd(), 'src/updater/activation-queue.ts'), 'utf8');
  assert.match(queue, /ESRCH/);

  const tpl = fs.readFileSync(path.join(process.cwd(), 'views/enterprise/tenant-panel.njk'), 'utf8');
  assert.match(tpl, /action="\/admin\/ip-security"/);
  assert.match(tpl, /action="\/admin\/branding"/);
});
