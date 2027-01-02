import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { CMS_VERSION, SESSION_COOKIE_NAME } from '../src/core/constants.js';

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

test('v1.1.6 Update Center UX: CMS_VERSION source of truth (even with stale config), sequential upgrade enforcement, & verified completion', async () => {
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

    // Simulate stale persisted config version ('1.0.0') while running compiled CMS_VERSION ('1.1.6')
    const cfg = ctx.configStore.get()!;
    (cfg as unknown as { version: string }).version = '1.0.0';
    ctx.configStore.save(cfg);

    // 1. Running 1.1.6 + remote 1.1.6 -> 0 updates (ignores stale config 1.0.0!)
    const sha115 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha115,
      availableVersion: '1.1.6',
      incoming: [{ sha: sha115, version: '1.1.6', source: 'b'.repeat(40), date: '2026-12-27T10:00:00Z', summary: 'v1.1.6' }],
    });
    const rSame = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rSame.statusCode, 200);
    assert.match(rSame.body, new RegExp(`v${CMS_VERSION}`));
    assert.match(rSame.body, /Your BasketHunt CMS is up to date\./);

    // 2. Running 1.1.6 + remote older 1.1.4 -> 0 updates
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

    const staleSelection = await app.inject({
      method: 'POST', url: '/super-admin/updates/git/download',
      headers: { ...headers, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: session.csrfToken, target_sha: sha115 }).toString(),
    });
    assert.equal(staleSelection.statusCode, 400);
    assert.match(staleSelection.body, /no longer eligible/);

    // 3. Running 2.0.0 + genuinely newer 2.2.0 and 2.2.1 -> 2 updates + sequential enforcement
    const sha120 = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const sha121 = '1111111111111111111111111111111111111111';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha121,
      availableVersion: '2.3.1',
      downloadStage: 'downloading',
      downloadProgress: 42,
      incoming: [
        { sha: sha121, version: '2.3.1', source: '2'.repeat(40), date: '2026-12-28T12:00:00Z', summary: 'v2.3.1' },
        { sha: sha120, version: '2.3.0', source: '3'.repeat(40), date: '2026-12-28T08:00:00Z', summary: 'v2.3.0' },
      ],
    });
    const rTwo = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rTwo.statusCode, 200);
    assert.match(rTwo.body, /2 updates are available\./);
    assert.match(rTwo.body, /Install v2\.3\.0 first/);
    assert.match(rTwo.body, /1\. Checking for updates[\s\S]*completed/);
    assert.match(rTwo.body, /2\. Downloading update[\s\S]*current/);

    // Attempting to skip v2.3.0 and download v2.3.1 directly must fail (400)
    const skipRes = await app.inject({
      method: 'POST',
      url: '/super-admin/updates/git/download',
      headers: { ...headers, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ _csrf: session.csrfToken, target_sha: sha121, target_version: '2.3.1' }).toString(),
    });
    assert.equal(skipRes.statusCode, 400);
    assert.match(skipRes.body, /Sequential upgrade required: install v2\.3\.0 before v2\.3\.1/);

    // 4. Duplicate builds of 2.3.0 -> 1 eligible update
    const sha120b = '4444444444444444444444444444444444444444';
    writeState({
      lastCheckAt: new Date().toISOString(),
      lastCheckStatus: 'update_available',
      availableCommitSha: sha120b,
      availableVersion: '2.3.0',
      downloadStage: 'idle',
      incoming: [
        { sha: sha120b, version: '2.3.0', source: '5'.repeat(40), date: '2026-12-28T10:00:00Z', summary: 'rebuild' },
        { sha: sha120, version: '2.3.0', source: '3'.repeat(40), date: '2026-12-28T08:00:00Z', summary: 'initial' },
      ],
    });
    const rDup = await app.inject({ method: 'GET', url: '/super-admin/updates', headers });
    assert.equal(rDup.statusCode, 200);
    assert.match(rDup.body, /1 update is available\./);

    // 5. ?status=git_activated without confirmed completed activation must NOT claim update succeeded
    const unverifiedAct = await app.inject({ method: 'GET', url: '/super-admin/updates?status=git_activated', headers });
    assert.equal(unverifiedAct.statusCode, 200);
    assert.ok(!unverifiedAct.body.includes(`BasketHunt CMS has been successfully updated to v${CMS_VERSION}.`));
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
