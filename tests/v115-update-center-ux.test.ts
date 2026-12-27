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

test('v1.1.5 Update Center UX: semver filtering, deduplication, cumulative upgrades, error states & real progress stages', async () => {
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

    const stateFile = path.join(ctx.paths.updateStateDir, 'git-update-state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const writeState = (patch: Record<string, unknown>) => {
      const base = ctx.gitReleaseService.getState();
      fs.writeFileSync(stateFile, JSON.stringify({ ...base, ...patch }, null, 2));
    };
    const setInstalledVer = (v: string) => {
      const cfg = ctx.configStore.get()!;
      (cfg as unknown as { version: string }).version = v;
      ctx.configStore.save(cfg);
    };

    // Scenario A: Installed 1.1.5, latest 1.1.5 -> 0 updates
    setInstalledVer('1.1.5');
    const sha115 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha115,
      availableVersion: '1.1.5',
      incoming: [{ sha: sha115, version: '1.1.5', source: 'b'.repeat(40), date: '2026-12-27T10:00:00Z', summary: 'v1.1.5' }],
    });
    const rSame = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rSame.statusCode, 200);
    assert.match(rSame.body, /Your BasketHunt CMS is up to date\./);
    assert.ok(!rSame.body.includes('1 update is available.'));

    // Scenario B: Installed 1.1.5, remote older 1.1.4 -> 0 updates (no normal upgrade)
    const sha114 = 'cccccccccccccccccccccccccccccccccccccccc';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha114,
      availableVersion: '1.1.4',
      incoming: [{ sha: sha114, version: '1.1.4', source: 'd'.repeat(40), date: '2026-12-27T08:00:00Z', summary: 'v1.1.4' }],
    });
    const rOlder = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rOlder.statusCode, 200);
    assert.match(rOlder.body, /Your BasketHunt CMS is up to date\./);

    // Scenario C: Installed 1.1.4, latest 1.1.5 -> 1 update
    setInstalledVer('1.1.4');
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha115,
      availableVersion: '1.1.5',
      incoming: [{ sha: sha115, version: '1.1.5', source: 'b'.repeat(40), date: '2026-12-27T10:00:00Z', summary: 'chore(production): publish v1.1.5' }],
    });
    const rOne = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rOne.statusCode, 200);
    assert.match(rOne.body, /1 update is available\./);
    assert.ok(!rOne.body.includes('chore(production): publish'));
    assert.ok(!rOne.body.includes(sha115.slice(0, 12)));

    // Scenario D: Duplicate builds of 1.1.5 -> still 1 eligible update
    const sha115b = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha115b,
      availableVersion: '1.1.5',
      incoming: [
        { sha: sha115b, version: '1.1.5', source: 'f'.repeat(40), date: '2026-12-27T12:00:00Z', summary: 'rebuild' },
        { sha: sha115, version: '1.1.5', source: 'b'.repeat(40), date: '2026-12-27T10:00:00Z', summary: 'initial' },
      ],
    });
    const rDup = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rDup.statusCode, 200);
    assert.match(rDup.body, /1 update is available\./);

    // Scenario E: Installed 1.1.3, available 1.1.4 and 1.1.5 -> 2 updates + real progress stages
    setInstalledVer('1.1.3');
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha115b,
      availableVersion: '1.1.5',
      downloadStage: 'downloading',
      downloadProgress: 42,
      incoming: [
        { sha: sha115b, version: '1.1.5', source: 'f'.repeat(40), date: '2026-12-27T12:00:00Z', summary: 'v1.1.5' },
        { sha: sha114, version: '1.1.4', source: 'd'.repeat(40), date: '2026-12-27T08:00:00Z', summary: 'v1.1.4' },
      ],
    });
    const rTwo = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rTwo.statusCode, 200);
    assert.match(rTwo.body, /2 updates are available\./);
    assert.match(rTwo.body, /1\. Checking for updates[\s\S]*completed/);
    assert.match(rTwo.body, /2\. Downloading update[\s\S]*current/);

    // Scenario F: Failed check -> never displays up to date
    setInstalledVer('1.1.5');
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'error',
      lastError: 'Authentication failed (HTTP 401)',
      availableCommitSha: null,
      downloadStage: 'idle',
      incoming: [],
    });
    const rErr = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rErr.statusCode, 200);
    assert.match(rErr.body, /Unable to check for updates\. Please try again\./);
    assert.ok(!rErr.body.includes('Your BasketHunt CMS is up to date.'));
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
