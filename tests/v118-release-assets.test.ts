import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { CMS_VERSION, SESSION_COOKIE_NAME } from '../src/core/constants.js';
import { getBuildFingerprint, getReleaseAssetChecksums } from '../src/core/release-assets.js';

function sha256Prefix(buf: Buffer, len = 12): string {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, len);
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function updateJar(jar: Map<string, string>, setCookie: string | string[] | undefined): void {
  if (!setCookie) return;
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  for (const raw of list) {
    const first = raw.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
}

test('v1.1.8: /cms-assets/<fingerprint>/* bypasses upstream /assets/* interception, enforces immutable caching, blocks traversal, and surfaces diagnostics', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  process.env.BH_DISABLE_IMAGE_BACKFILL = 'true';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v118-assets-'));
  for (const dir of ['views', 'public', 'migrations', 'bootstrap', 'scripts', 'deploy']) {
    if (fs.existsSync(dir)) fs.cpSync(dir, path.join(root, dir), { recursive: true });
  }

  const { app, ctx } = await createCmsApp({ appRoot: root, consoleLogging: false });
  await ctx.installerService.executeInstall({
    db: { driver: 'sqlite', prefix: 'bh_' },
    site: { siteName: 'Asset Test CMS', siteUrl: 'http://127.0.0.1', timezone: 'UTC', language: 'en' },
    admin: { fullName: 'Admin', email: 'admin@assets.local', password: 'StrongPassword123!', confirmPassword: 'StrongPassword123!' },
  });
  const session = await ctx.sessions.create({ adminId: 1, ipAddress: '127.0.0.1', userAgent: 'test' });
  const cmsUrl = await app.listen({ port: 0, host: '127.0.0.1' });

  // Upstream proxy simulating OpenLiteSpeed serving stale v1.1.7 files for /assets/*
  const staleCss = Buffer.from('/* stale v1.1.7 css from docroot */');
  const proxyServer = http.createServer(async (req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl.startsWith('/assets/')) {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
      res.end(staleCss);
      return;
    }
    const upstream = await fetch(`${cmsUrl}${reqUrl}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      redirect: 'manual',
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    const outHeaders: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      if (k.toLowerCase() !== 'content-encoding' && k.toLowerCase() !== 'transfer-encoding') {
        outHeaders[k] = v;
      }
    });
    res.writeHead(upstream.status, outHeaders);
    res.end(buf);
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyAddr = proxyServer.address() as { port: number };
  const proxyBase = `http://127.0.0.1:${proxyAddr.port}`;

  try {
    const fp = getBuildFingerprint(ctx.paths);
    const sums = getReleaseAssetChecksums(ctx.paths);
    const expectedCssHash = sums['css/baskethunt.css']!;

    // 1. Login HTML references /cms-assets/<fp>/css/baskethunt.css (not /assets/...)
    const loginRes = await fetch(`${proxyBase}/login`);
    assert.equal(loginRes.status, 200);
    const loginHtml = await loginRes.text();
    assert.ok(loginHtml.includes(`/cms-assets/${fp}/css/baskethunt.css`), 'Login HTML should reference /cms-assets/<fp>/css/baskethunt.css');
    assert.ok(loginHtml.includes(`/cms-assets/${fp}/js/cms.js`), 'Login HTML should reference /cms-assets/<fp>/js/cms.js');

    // 2. Legacy /assets/css/baskethunt.css returns stale CSS through proxy, while /cms-assets/<fp>/css/baskethunt.css returns exact active CSS
    const staleRes = await fetch(`${proxyBase}/assets/css/baskethunt.css`);
    assert.equal(sha256Prefix(Buffer.from(await staleRes.arrayBuffer())), sha256Prefix(staleCss));

    const freshCssRes = await fetch(`${proxyBase}/cms-assets/${fp}/css/baskethunt.css`);
    assert.equal(freshCssRes.status, 200);
    assert.equal(freshCssRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const etag = freshCssRes.headers.get('etag');
    assert.ok(etag);
    const freshCssBuf = Buffer.from(await freshCssRes.arrayBuffer());
    assert.equal(sha256Prefix(freshCssBuf), expectedCssHash);

    // Conditional 304 check
    const res304 = await fetch(`${proxyBase}/cms-assets/${fp}/css/baskethunt.css`, {
      headers: { 'if-none-match': etag! },
    });
    assert.equal(res304.status, 304);

    // 3. Mismatched fingerprint & path traversal blocked
    const badFp = await fetch(`${proxyBase}/cms-assets/1.0.0-wrong/css/baskethunt.css`);
    assert.equal(badFp.status, 404);
    const trav1 = await fetch(`${proxyBase}/cms-assets/${fp}/../../private/cms.config.json`);
    assert.equal(trav1.status, 404);
    const trav2 = await fetch(`${proxyBase}/cms-assets/${fp}/..%2F..%2Fsrc/server.ts`);
    assert.equal(trav2.status, 404);

    // 4. Update Center diagnostics exposes expected build fingerprint and asset hashes
    const updRes = await fetch(`${proxyBase}/super-admin/updates`, {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${session.rawToken}` },
    });
    assert.equal(updRes.status, 200);
    const updHtml = await updRes.text();
    assert.match(updHtml, /Asset Delivery Diagnostics \(Read-Only\)/);
    assert.ok(updHtml.includes(fp));
    assert.ok(updHtml.includes(expectedCssHash));
  } finally {
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test(`v1.1.7 (af5fa3d) upgrades to v${CMS_VERSION} and /cms-assets/<fp>/ delivers v${CMS_VERSION} CSS even when root /assets/* is stale`, async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v117-to-v118-'));
  const appRoot = path.join(workRoot, 'app');
  const bareRepo = path.join(workRoot, 'remote.git');
  const repoWork = path.join(workRoot, 'repo-work');
  const prodStage = path.join(workRoot, 'prod-stage');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(repoWork, { recursive: true });

  // Export v1.1.7 (af5fa3d)
  const tarBuf = execFileSync('git', ['archive', '--format=tar', 'af5fa3d'], { maxBuffer: 50 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', appRoot], { input: tarBuf });
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(appRoot, 'node_modules'));
  execFileSync(process.execPath, [path.join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
    cwd: appRoot,
  });
  execFileSync(process.execPath, [path.join(appRoot, 'tools', 'copy-assets.mjs')], { cwd: appRoot });

  // Prepare candidate v1.1.8 production tree
  const srcSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('node', ['tools/prepare-production-tree.mjs', '--out', prodStage, '--version', CMS_VERSION, '--commit', srcSha], {
    cwd: process.cwd(),
  });
  fs.rmSync(path.join(prodStage, 'node_modules'), { recursive: true, force: true });
  execFileSync('git', ['init', '--bare', bareRepo]);
  execFileSync('git', ['-C', repoWork, 'init', '-b', 'production']);
  execFileSync('git', ['-C', repoWork, 'config', 'user.email', 'release@baskethunt.test']);
  execFileSync('git', ['-C', repoWork, 'config', 'user.name', 'Release Bot']);
  fs.cpSync(prodStage, repoWork, { recursive: true });
  execFileSync('git', ['-C', repoWork, 'add', '-A']);
  execFileSync('git', ['-C', repoWork, 'commit', '-m', `chore(production): publish v${CMS_VERSION} from ${srcSha}`]);
  execFileSync('git', ['-C', repoWork, 'remote', 'add', 'origin', bareRepo]);
  execFileSync('git', ['-C', repoWork, 'push', '-u', 'origin', 'production']);
  execFileSync('git', ['init'], { cwd: appRoot });
  execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: appRoot });

  const port = 44500 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['app.cjs'], {
    cwd: appRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'production',
      BH_ALLOW_SQLITE_TEST: 'true',
      BH_DISABLE_AUTO_UPDATER: 'true',
      BH_DISABLE_IMAGE_BACKFILL: 'true',
      BH_SKIP_NPM_CI_IN_TEST: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const jar = new Map<string, string>();

  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`${baseUrl}/livez`)).status === 200) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(ready, true);

    const instGet = await fetch(`${baseUrl}/install`);
    updateJar(jar, instGet.headers.getSetCookie?.() || instGet.headers.get('set-cookie') || undefined);
    const instHtml = await instGet.text();
    const installCsrf = instHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || jar.get('bh_cms_csrf') || '';
    const installRes = await fetch(`${baseUrl}/install/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': installCsrf },
      body: JSON.stringify({
        _csrf: installCsrf,
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'Upgrade v118 Org',
        site_url: baseUrl,
        timezone: 'UTC',
        language: 'en',
        org_name: 'Upgrade v118 Org',
        org_slug: 'upgrade-v118',
        org_email: 'admin@v118.test',
        org_country: 'US',
        org_timezone: 'UTC',
        operating_mode: 'single_tenant',
        admin_name: 'Owner',
        admin_email: 'owner@v118.test',
        admin_password: 'OwnerPassword123!',
        admin_password_confirm: 'OwnerPassword123!',
      }),
    });
    assert.equal(installRes.status, 200);

    const loginPage = await fetch(`${baseUrl}/login`);
    updateJar(jar, loginPage.headers.getSetCookie?.() || loginPage.headers.get('set-cookie') || undefined);
    const loginCsrf = (await loginPage.text()).match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || jar.get('bh_cms_csrf') || '';
    const loginPost = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: loginCsrf, email: 'owner@v118.test', password: 'OwnerPassword123!' }),
    });
    assert.equal(loginPost.status, 302);
    updateJar(jar, loginPost.headers.getSetCookie?.() || loginPost.headers.get('set-cookie') || undefined);

    const updHtml = await (await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } })).text();
    const updCsrf = updHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    await fetch(`${baseUrl}/super-admin/updates/git/auth`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: updCsrf,
        repository: 'weesaalcummar/Node-CMS',
        branch: 'production',
        auth_method: 'git_remote',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    const chk = await fetch(`${baseUrl}/super-admin/updates/git/check`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: updCsrf }),
    });
    assert.equal(chk.status, 200);
    const dl = await fetch(`${baseUrl}/super-admin/updates/git/download`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: updCsrf }),
    });
    const dlJson = (await dl.json()) as { ok: boolean; release?: { releaseId: string } };
    assert.equal(dl.status, 200);
    assert.ok(dlJson.release?.releaseId);

    await fetch(`${baseUrl}/super-admin/updates/git/activate`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: updCsrf,
        release_id: dlJson.release.releaseId,
        action: 'now',
        confirm_activate: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });

    let upgradedHtml = '';
    for (let i = 0; i < 60; i++) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200) {
          const text = await sa.text();
          if (text.includes(`v${CMS_VERSION}`)) {
            upgradedHtml = text;
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(upgradedHtml.includes(`v${CMS_VERSION}`));

    // Verify upgraded HTML references /cms-assets/<fp>/css/baskethunt.css and serves v1.1.8 CSS (with 32px parent height)
    const cssMatch = upgradedHtml.match(/\/cms-assets\/[^"']+\/css\/baskethunt\.css/);
    assert.ok(cssMatch?.[0], 'Expected /cms-assets/<fp>/css/baskethunt.css in upgraded v1.1.8 HTML');
    const cssRes = await fetch(`${baseUrl}${cssMatch[0]}`);
    assert.equal(cssRes.status, 200);
    const cssText = await cssRes.text();
    const expectedCss = fs.readFileSync(path.join(process.cwd(), 'public/assets/css/baskethunt.css'));
    assert.equal(sha256Prefix(Buffer.from(cssText)), sha256Prefix(expectedCss));
    assert.ok(cssText.includes('min-height: 32px'), 'Expected v1.1.8 32px sidebar parent height in delivered CSS');

    // Roll back to v1.1.7
    const updV118 = await (await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } })).text();
    const csrfV118 = updV118.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const backupId = updV118.match(/openRollback\('([^']+)'/)?.[1] || '';
    assert.ok(backupId);
    await fetch(`${baseUrl}/super-admin/updates/rollback`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: csrfV118,
        backup_id: backupId,
        confirm_rollback: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });

    let rolledBack = false;
    for (let i = 0; i < 60; i++) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200 && (await sa.text()).includes('v1.1.7')) {
          rolledBack = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(rolledBack, true, 'Failed to roll back from v1.1.8 to v1.1.7');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});
