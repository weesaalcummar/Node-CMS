import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { SESSION_COOKIE_NAME } from '../src/core/constants.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTemplateDirs(root: string): void {
  for (const dir of ['views', 'public', 'migrations', 'bootstrap', 'scripts', 'deploy']) {
    if (fs.existsSync(dir)) {
      fs.cpSync(dir, path.join(root, dir), { recursive: true });
    }
  }
}

test('v1.1.5 Update Center UX: branding, hidden technical IDs, deduplication, cumulative upgrades, error states & diagnostics', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const root = createTempDir('bh-v115-ux-');
  copyTemplateDirs(root);
  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });

  try {
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'UX Audit CMS', siteUrl: 'https://ux.local', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'UX Owner', email: 'owner@ux.local', password: 'OwnerPassword123!', confirmPassword: 'OwnerPassword123!' },
    });

    const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` };

    // Helper to set git update state directly for controlled scenario testing
    const stateFile = path.join(ctx.paths.updateStateDir, 'git-update-state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const writeState = (patch: Record<string, unknown>) => {
      const base = ctx.gitReleaseService.getState();
      fs.writeFileSync(stateFile, JSON.stringify({ ...base, ...patch }, null, 2));
    };

    // 1. No pending updates -> clean product branding, no technical SHAs or "GitHub updates"
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'up_to_date',
      availableCommitSha: null,
      availableVersion: null,
      incoming: [],
    });
    const rUpToDate = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rUpToDate.statusCode, 200);
    assert.match(rUpToDate.body, /BasketHunt CMS Updates/);
    assert.match(rUpToDate.body, /Update Connection Settings/);
    assert.match(rUpToDate.body, /Automatically check for updates every 5 minutes/);
    assert.match(rUpToDate.body, /Your BasketHunt CMS is up to date\./);
    assert.ok(!rUpToDate.body.includes('GitHub updates'));
    assert.ok(!rUpToDate.body.includes('Configure GitHub Authorization'));
    assert.ok(!rUpToDate.body.includes('Check GitHub every 5 minutes'));

    // 2. One pending update
    const sha1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha1,
      availableVersion: '1.1.5',
      incoming: [
        { sha: sha1, version: '1.1.5', source: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', date: '2026-12-27T10:00:00Z', summary: 'chore(production): publish v1.1.5' },
      ],
    });
    const rOne = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rOne.statusCode, 200);
    assert.match(rOne.body, /1 update is available\./);
    assert.match(rOne.body, /Enterprise Foundation Update/);
    assert.ok(!rOne.body.includes('chore(production): publish'));
    assert.ok(!rOne.body.includes(sha1.slice(0, 12)));

    // 3. Duplicate builds of same version -> still counts as 1 distinct update
    const shaDup = 'cccccccccccccccccccccccccccccccccccccccc';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: shaDup,
      availableVersion: '1.1.5',
      incoming: [
        { sha: shaDup, version: '1.1.5', source: 'dddddddddddddddddddddddddddddddddddddddd', date: '2026-12-27T12:00:00Z', summary: 'rebuild' },
        { sha: sha1, version: '1.1.5', source: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', date: '2026-12-27T10:00:00Z', summary: 'initial' },
      ],
    });
    const rDup = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rDup.statusCode, 200);
    assert.match(rDup.body, /1 update is available\./);

    // 4. Multiple pending updates (1.1.4 + 1.1.5) -> "2 updates are available." + Update to Latest Version
    const sha114 = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: shaDup,
      availableVersion: '1.1.5',
      incoming: [
        { sha: shaDup, version: '1.1.5', source: 'dddddddddddddddddddddddddddddddddddddddd', date: '2026-12-27T12:00:00Z', summary: 'v1.1.5' },
        { sha: sha114, version: '1.1.4', source: 'ffffffffffffffffffffffffffffffffffffffff', date: '2026-12-27T08:00:00Z', summary: 'v1.1.4' },
      ],
    });
    const rMulti = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rMulti.statusCode, 200);
    assert.match(rMulti.body, /2 updates are available\./);
    assert.match(rMulti.body, /Update to Latest Version \(v1\.1\.5\)/);

    // 5. Failed check / network / auth error -> never displays up to date
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'error',
      lastError: 'Authentication failed (HTTP 401)',
      availableCommitSha: null,
      incoming: [],
    });
    const rErr = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rErr.statusCode, 200);
    assert.match(rErr.body, /Unable to check for updates\. Please try again\./);
    assert.ok(!rErr.body.includes('Your BasketHunt CMS is up to date.'));

    // 6. Diagnostic logs endpoint retains technical info without leaking secrets
    const diagRes = await app.inject({ method: 'GET', url: '/super-admin/updates/git/diagnostics', headers });
    assert.equal(diagRes.statusCode, 200);
    assert.ok(!diagRes.body.includes('github_pat_'));
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
