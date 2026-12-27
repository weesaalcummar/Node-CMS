import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import tarStream from 'tar-stream';
import { createCmsApp } from '../src/core/app-factory.js';
import { extractTarGzSecure } from '../src/updater/tar-extract.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTemplateDirs(root: string): void {
  for (const dir of ['views', 'public', 'migrations', 'bootstrap', 'scripts', 'deploy']) {
    if (fs.existsSync(dir)) {
      fs.cpSync(dir, path.join(root, dir), { recursive: true });
    }
  }
  for (const file of ['app.cjs', 'ecosystem.config.cjs', 'package.json', 'package-lock.json']) {
    if (fs.existsSync(file)) {
      fs.copyFileSync(file, path.join(root, file));
    }
  }
}

async function buildTarGzBuffer(
  entries: Array<{ name: string; type?: 'file' | 'directory' | 'symlink' | 'link'; content?: string | Buffer; linkname?: string }>
): Promise<Buffer> {
  const pack = tarStream.pack();
  for (const entry of entries) {
    const type = entry.type || 'file';
    if (type === 'file') {
      const buf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content || '', 'utf8');
      pack.entry({ name: entry.name, type: 'file', size: buf.length, mode: 0o644 }, buf);
    } else if (type === 'directory') {
      pack.entry({ name: entry.name, type: 'directory', mode: 0o755 });
    } else {
      pack.entry({ name: entry.name, type, linkname: entry.linkname || '/etc/passwd' });
    }
  }
  pack.finalize();

  const chunks: Buffer[] = [];
  for await (const chunk of pack.pipe(zlib.createGzip())) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

test('extractTarGzSecure blocks path traversal, absolute paths, symlinks, hardlinks, and decompression bombs', async () => {
  const tmpDir = createTempDir('bh-tar-sec-');
  try {
    const cases: Array<{ label: string; entries: Parameters<typeof buildTarGzBuffer>[0]; pattern: RegExp; opts?: Parameters<typeof extractTarGzSecure>[2] }> = [
      {
        label: 'path traversal',
        entries: [{ name: 'repo-sha/../evil.txt', content: 'pwn' }],
        pattern: /traversal/i,
      },
      {
        label: 'absolute path',
        entries: [{ name: '/etc/evil.txt', content: 'pwn' }],
        pattern: /absolute/i,
      },
      {
        label: 'symlink',
        entries: [{ name: 'repo-sha/bad-link', type: 'symlink', linkname: '/etc/passwd' }],
        pattern: /symlink/i,
      },
      {
        label: 'hardlink',
        entries: [{ name: 'repo-sha/bad-hardlink', type: 'link', linkname: '/etc/passwd' }],
        pattern: /link/i,
      },
      {
        label: 'oversized extraction',
        entries: [{ name: 'repo-sha/big.bin', content: Buffer.alloc(64 * 1024, 65) }],
        pattern: /maximum allowed size/i,
        opts: { maxExtractedBytes: 16 * 1024 },
      },
    ];

    for (const c of cases) {
      const tgzPath = path.join(tmpDir, `${c.label.replace(/\s+/g, '-')}.tar.gz`);
      const destDir = path.join(tmpDir, `out-${c.label.replace(/\s+/g, '-')}`);
      fs.writeFileSync(tgzPath, await buildTarGzBuffer(c.entries));
      await assert.rejects(() => extractTarGzSecure(tgzPath, destDir, c.opts), c.pattern, `Expected rejection for ${c.label}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GitHub HTTPS updater downloads, extracts, and stages without external tar or git on PATH', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const appRoot = createTempDir('bh-notar-app-');
  copyTemplateDirs(appRoot);

  const commitSha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const prefix = `weesaalcummar-Node-CMS-${commitSha.slice(0, 7)}`;

  const manifest = JSON.stringify({ version: '1.2.0', minCompatibleVersion: '1.1.4', cumulativeUpgradeSupported: true, releaseTitle: 'Preview notes' });
  const validTarGz = await buildTarGzBuffer([
    { name: `${prefix}/`, type: 'directory' },
    { name: `${prefix}/release-metadata.json`, content: manifest },
    { name: `${prefix}/package.json`, content: JSON.stringify({ name: 'baskethunt-cms', version: '1.2.0', engines: { node: '>=20.0.0' } }) },
    { name: `${prefix}/package-lock.json`, content: JSON.stringify({ name: 'baskethunt-cms', version: '1.2.0', lockfileVersion: 3 }) },
    { name: `${prefix}/app.cjs`, content: 'module.exports = { startupPreflight: () => ({ ok: true }) };\n' },
    { name: `${prefix}/bootstrap/supervisor.mjs`, content: 'export const ok = true;\n' },
    { name: `${prefix}/ecosystem.config.cjs`, content: 'module.exports = { apps: [] };\n' },
    { name: `${prefix}/dist/src/server.js`, content: 'exports.ok = true;\n' },
    { name: `${prefix}/dist/migrations/0001_initial_schema.js`, content: 'exports.ok = true;\n' },
    {
      name: `${prefix}/BUILD-INFO.json`,
      content: JSON.stringify({ product: 'baskethunt-cms', version: '1.2.0', commitSha, buildTimestampUtc: new Date().toISOString() }),
    },
  ]);

  const badSymlinkTarGz = await buildTarGzBuffer([
    { name: `${prefix}/evil-link`, type: 'symlink', linkname: '/etc/passwd' },
  ]);

  let serveBadTarball = false;
  const server = http.createServer((req, res) => {
    const url = req.url || '';
    if (url.includes('/branches/production')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ commit: { sha: commitSha } }));
      return;
    }
    if (url.endsWith('/contents/release-metadata.json?ref=' + commitSha)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(manifest);
      return;
    }
    if (url.includes('/commits')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            sha: commitSha,
            commit: {
              message: `chore(production): publish v1.2.0 from ${'deadbeef'.repeat(5)}`,
              committer: { date: new Date().toISOString() },
            },
          },
        ])
      );
      return;
    }
    if (url.includes('/tarball/')) {
      const payload = serveBadTarball ? badSymlinkTarGz : validTarGz;
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(payload.length) });
      res.end(payload);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const prevApiBase = process.env.BH_GITHUB_API_BASE;
  const prevPath = process.env.PATH;

  try {
    process.env.BH_GITHUB_API_BASE = `http://127.0.0.1:${addr.port}`;
    const { app, ctx } = await createCmsApp({ appRoot, consoleLogging: false });

    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Restricted PATH CMS', siteUrl: 'https://restricted.test', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@restricted.test', password: 'Test-Only-12345!', confirmPassword: 'Test-Only-12345!' },
    });

    ctx.gitReleaseService.saveAuthConfig({
      repository: 'weesaalcummar/Node-CMS',
      branch: 'production',
      authMethod: 'pat',
      token: 'ghp_test_token_1234567890',
      actor: 'owner@restricted.test',
    });

    // Restrict PATH so neither `tar` nor `git` binaries exist on PATH
    process.env.PATH = '/nonexistent';

    const check = await ctx.gitReleaseService.checkForUpdates();
    assert.equal(check.lastCheckStatus, 'update_available');
    assert.equal(check.availableCommitSha, commitSha);
    assert.equal(check.availableVersion, '1.2.0');
    assert.equal(check.incoming?.[0]?.metadata?.releaseTitle, 'Preview notes');

    // 1. Failing tarball (symlink) cleans up temp .tar.gz and surfaces actionable downloadError
    serveBadTarball = true;
    await assert.rejects(() => ctx.gitReleaseService.downloadAndStageUpdate({ skipNpmInstall: true, actor: 'owner@restricted.test' }));
    const failedState = ctx.gitReleaseService.getState();
    assert.equal(failedState.downloadStage, 'failed');
    assert.equal(failedState.downloadErrorCode, 'UPDATE_ARCHIVE_EXTRACTION_FAILED');
    assert.equal(failedState.lastSuccessfulStage, 'downloading_archive');
    assert.ok(failedState.downloadProgress >= 28);
    assert.match(failedState.downloadError || '', /Archive extraction failed:.*symlink/i);
    assert.equal(fs.readdirSync(ctx.paths.tempDir).filter((f) => f.endsWith('.tar.gz')).length, 0);
    assert.equal(fs.readdirSync(ctx.paths.releasesRoot).length, 0);

    // 1b. Diagnostics endpoint and clear-failed endpoint
    const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
    const diagRes = await app.inject({
      method: 'GET',
      url: '/super-admin/updates/git/diagnostics',
      headers: { cookie: `bh_cms_session=${session.rawToken}` },
    });
    assert.equal(diagRes.statusCode, 200);
    assert.match(diagRes.body, /UPDATE_ARCHIVE_EXTRACTION_FAILED/);

    const clearRes = await app.inject({
      method: 'POST',
      url: '/super-admin/updates/git/clear-failed',
      headers: { cookie: `bh_cms_session=${session.rawToken}`, 'content-type': 'application/x-www-form-urlencoded' },
      payload: `_csrf=${session.csrfToken}`,
    });
    assert.equal(clearRes.statusCode, 302);
    assert.equal(ctx.gitReleaseService.getState().downloadErrorCode, null);

    // 2. Valid tarball extracts purely in Node without `tar` or `git` on PATH
    serveBadTarball = false;
    const staged = await ctx.gitReleaseService.downloadAndStageUpdate({ skipNpmInstall: true, actor: 'owner@restricted.test' });
    assert.equal(staged.version, '1.2.0');
    assert.equal(staged.productionCommitSha, commitSha);
    assert.equal(ctx.gitReleaseService.getState().downloadProgress, 100);
    assert.equal(ctx.gitReleaseService.getState().downloadError, null);
    assert.equal(fs.readdirSync(ctx.paths.tempDir).filter((f) => f.endsWith('.tar.gz')).length, 0);

    await app.close();
  } finally {
    if (prevApiBase === undefined) delete process.env.BH_GITHUB_API_BASE;
    else process.env.BH_GITHUB_API_BASE = prevApiBase;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(appRoot, { recursive: true, force: true });
  }
});
