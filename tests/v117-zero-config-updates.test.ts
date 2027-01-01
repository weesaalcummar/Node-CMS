import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { loadTrustedPublicKeys, OFFICIAL_UPDATE_PUBLIC_KEY_PEM } from '../src/updater/crypto.js';

test('v1.1.17: official Ed25519 release key is pre-trusted in production with zero manual config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v117-trust-'));
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const keys = loadTrustedPublicKeys(dir, [], path.join(dir, 'config'));
    assert.ok(keys.length >= 1, 'Expected embedded official key to be loaded');
    assert.equal(keys[0]!.keyId, 'b347a3fb2b502c2c');
    assert.equal(keys[0]!.pem, OFFICIAL_UPDATE_PUBLIC_KEY_PEM.trim());
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.1.17: Update Center template separates Overview, History, Manual Upload, and Diagnostics tabs', () => {
  const njk = fs.readFileSync(path.join(process.cwd(), 'views/updates/index.njk'), 'utf8');
  const ovIdx = njk.indexOf('x-show="activeTab === \'overview\'"');
  const panelIdx = njk.indexOf('BasketHunt CMS Updates');
  const histIdx = njk.indexOf('x-show="activeTab === \'history\'"');
  const manIdx = njk.indexOf('x-show="activeTab === \'manual\'"');
  const diagIdx = njk.indexOf('x-show="activeTab === \'diagnostics\'"');

  assert.ok(ovIdx > 0 && panelIdx > ovIdx && panelIdx < manIdx, 'Overview panel must live inside overview tab');
  assert.ok(histIdx > manIdx, 'History tab must be separate from Manual Upload tab');
  assert.ok(diagIdx > histIdx, 'Diagnostics tab must be separate from History tab');
  assert.equal(njk.includes('Not checked yet'), true);
});

test('v1.1.17: anonymous HTTPS update discovery works without Git CLI, .git dir, or PAT (and retries on invalid PAT)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v117-nogit-'));
  const prevSqlite = process.env.BH_ALLOW_SQLITE_TEST;
  const prevApi = process.env.BH_GITHUB_API_BASE;
  const prevPath = process.env.PATH;
  const prevRemote = process.env.BH_GIT_REMOTE_URL;
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  delete process.env.BH_GIT_REMOTE_URL;

  const targetSha = 'a'.repeat(40);
  let sawAnonRequest = false;
  let sawBadPat = false;

  const mock = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth === 'Bearer bad-pat-token') {
      sawBadPat = true;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }
    if (!auth) sawAnonRequest = true;
    const url = req.url || '/';
    if (url.includes('/branches/production')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ commit: { sha: targetSha } }));
      return;
    }
    if (url.includes('/commits')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([
        {
          sha: targetSha,
          commit: {
            message: `chore(production): publish v1.1.99 from ${'b'.repeat(40)}`,
            committer: { date: '2027-01-01T18:00:00Z' },
          },
        },
      ]));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
  });

  await new Promise<void>((r) => mock.listen(0, '127.0.0.1', r));
  const addr = mock.address() as { port: number };
  process.env.BH_GITHUB_API_BASE = `http://127.0.0.1:${addr.port}`;

  try {
    const { app, ctx } = await createCmsApp({ appRoot: dir, releaseDir: process.cwd(), consoleLogging: false });
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'NoGit Test', siteUrl: 'http://127.0.0.1:3000', adminPath: '/super-admin', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@test.local', password: 'StrongPassword!1', confirmPassword: 'StrongPassword!1' },
      organization: { name: 'NoGitOrg', slug: 'nogit-org', contactEmail: 'org@test.local', country: 'US', timezone: 'UTC' },
      updateSecurity: { skip: true },
    });

    // Clear PATH so `git` binary CANNOT be spawned
    process.env.PATH = '';

    // 1. Anonymous discovery with NO PAT, NO git CLI, NO .git directory
    const remoteCfg = ctx.gitReleaseService.resolveRemoteConfig();
    assert.equal(remoteCfg.useGitHubHttpsApi, true);
    assert.equal(remoteCfg.patToken, null);

    const state1 = await ctx.gitReleaseService.checkForUpdates();
    assert.equal(state1.lastCheckStatus, 'update_available');
    assert.equal(state1.availableCommitSha, targetSha);
    assert.equal(sawAnonRequest, true);

    // 2. Invalid PAT falls back anonymously to official public repo
    sawAnonRequest = false;
    ctx.gitReleaseService.saveAuthConfig({
      repository: 'weesaalcummar/Node-CMS',
      branch: 'production',
      authMethod: 'pat',
      token: 'bad-pat-token',
      actor: 'test',
    });
    const state2 = await ctx.gitReleaseService.checkForUpdates();
    assert.equal(sawBadPat, true);
    assert.equal(sawAnonRequest, true);
    assert.equal(state2.lastCheckStatus, 'update_available');

    await app.close();
  } finally {
    process.env.PATH = prevPath;
    if (prevSqlite === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST = prevSqlite;
    if (prevApi === undefined) delete process.env.BH_GITHUB_API_BASE;
    else process.env.BH_GITHUB_API_BASE = prevApi;
    if (prevRemote === undefined) delete process.env.BH_GIT_REMOTE_URL;
    else process.env.BH_GIT_REMOTE_URL = prevRemote;
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
