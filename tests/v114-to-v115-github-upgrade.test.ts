import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { CMS_VERSION } from '../src/core/constants.js';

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

test('Priority 8: Real v1.1.4 (6142f6e) upgrades to candidate v1.1.6 production tree via Git updater (with npm ci), converts JPEG favicon, rolls back & reinstalls', async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v114-gh-up-'));
  const v114Root = path.join(workRoot, 'app');
  const bareRepo = path.join(workRoot, 'remote.git');
  const repoWork = path.join(workRoot, 'remote-work');
  const prodStage = path.join(workRoot, 'prod-stage');
  fs.mkdirSync(v114Root, { recursive: true });
  fs.mkdirSync(bareRepo, { recursive: true });
  fs.mkdirSync(repoWork, { recursive: true });

  // 1. Export exact v1.1.4 (6142f6e) into isolated directory and compile
  const tarBuf = execFileSync('git', ['archive', '--format=tar', '6142f6e'], { maxBuffer: 50 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', v114Root], { input: tarBuf });
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(v114Root, 'node_modules'));
  execFileSync(process.execPath, [path.join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
    cwd: v114Root,
  });
  execFileSync(process.execPath, [path.join(v114Root, 'tools', 'copy-assets.mjs')], { cwd: v114Root });

  // 2. Prepare candidate v1.1.6 production tree and push to isolated bare git repo on branch 'production'
  execFileSync(process.execPath, ['tools/prepare-production-tree.mjs', '--out', prodStage], { cwd: process.cwd() });
  execFileSync('git', ['init', '--bare', bareRepo]);
  execFileSync('git', ['clone', bareRepo, repoWork], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoWork, 'checkout', '-b', 'production'], { stdio: 'ignore' });
  fs.cpSync(prodStage, repoWork, { recursive: true });
  execFileSync('git', ['-C', repoWork, 'config', 'user.email', 'ci@baskethunt.test']);
  execFileSync('git', ['-C', repoWork, 'config', 'user.name', 'CI']);
  execFileSync('git', ['-C', repoWork, 'add', '-A']);
  const srcSha = execFileSync('git', ['rev-parse', 'HEAD']).toString().trim();
  execFileSync('git', ['-C', repoWork, 'commit', '-m', `chore(production): publish v1.1.6 from ${srcSha}`]);
  execFileSync('git', ['-C', repoWork, 'push', 'origin', 'production'], { stdio: 'ignore' });

  // 3. Boot v1.1.4 via app.cjs
  const port = 46000 + Math.floor(Math.random() * 3000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['app.cjs'], {
    cwd: v114Root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      BH_ALLOW_SQLITE_TEST: 'true',
      BH_GIT_REMOTE_URL: bareRepo,
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d.toString()));
  child.stderr.on('data', (d) => (stderr += d.toString()));

  try {
    let live = false;
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(`${baseUrl}/livez`)).status === 200) {
          live = true;
          break;
        }
      } catch {
        // booting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(live, true, `v1.1.4 failed to boot.\nSTDOUT:${stdout}\nSTDERR:${stderr}`);

    // 4. Install v1.1.4 & login
    const jar = new Map<string, string>();
    const instGet = await fetch(`${baseUrl}/install`);
    updateJar(jar, instGet.headers.getSetCookie?.() || []);
    const instHtml = await instGet.text();
    const instCsrf =
      instHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || jar.get('bh_cms_csrf') || '';
    const instPost = await fetch(`${baseUrl}/install/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': instCsrf },
      body: JSON.stringify({
        _csrf: instCsrf,
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'GitHub Upgrade CMS',
        site_url: baseUrl,
        timezone: 'UTC',
        language: 'en',
        org_name: 'GitHub Upgrade Org',
        org_slug: 'gh-upgrade',
        org_email: 'admin@gh.test',
        org_country: 'US',
        org_timezone: 'UTC',
        operating_mode: 'single_tenant',
        admin_name: 'GH Owner',
        admin_email: 'owner@gh.test',
        admin_password: 'OwnerPassword123!',
        admin_password_confirm: 'OwnerPassword123!',
      }),
    });
    assert.equal(instPost.status, 200);

    const loginGet = await fetch(`${baseUrl}/login`);
    updateJar(jar, loginGet.headers.getSetCookie?.() || []);
    const loginHtml = await loginGet.text();
    const loginCsrf = loginHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || jar.get('bh_cms_csrf') || '';
    const loginPost = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: loginCsrf, email: 'owner@gh.test', password: 'OwnerPassword123!' }),
    });
    assert.equal(loginPost.status, 302);
    updateJar(jar, loginPost.headers.getSetCookie?.() || []);

    // 5. Configure git_remote auth on v1.1.4 -> check -> download (runs npm ci --omit=dev!) -> activate
    const updGet = await fetch(`${baseUrl}/updates`, { headers: { cookie: cookieHeader(jar) } });
    const updHtml = await updGet.text();
    const updCsrf = updHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';

    const authSave = await fetch(`${baseUrl}/updates/git/auth`, {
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
    assert.equal(authSave.status, 302);

    const chk = await fetch(`${baseUrl}/updates/git/check`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: updCsrf }),
    });
    assert.equal(chk.status, 200);
    const chkJson = (await chk.json()) as { state: { lastCheckStatus: string } };
    assert.equal(chkJson.state.lastCheckStatus, 'update_available');

    const dl = await fetch(`${baseUrl}/updates/git/download`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: updCsrf }),
    });
    const dlJson = (await dl.json()) as { ok: boolean; release?: { releaseId: string } };
    assert.equal(dl.status, 200, `Download/npm ci failed: ${JSON.stringify(dlJson)}`);
    assert.ok(dlJson.release?.releaseId);

    await fetch(`${baseUrl}/updates/git/activate`, {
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

    // 6. Wait for v1.1.6 to reload and answer /livez & /super-admin
    let upgraded = false;
    for (let i = 0; i < 60; i++) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200 && (await sa.text()).includes(`v${CMS_VERSION}`)) {
          upgraded = true;
          break;
        }
      } catch {
        // restarting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(upgraded, true, `Supervisor did not reload into v1.1.6 via Git updater.\nSTDOUT:${stdout}\nSTDERR:${stderr}`);

    // 7. Verify Sharp JPEG favicon upload works inside the Git-upgraded v1.1.6 release
    const designRes = await fetch(`${baseUrl}/super-admin/design`, { headers: { cookie: cookieHeader(jar) } });
    assert.equal(designRes.status, 200);
    const designCsrf = (await designRes.text()).match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const jpgFav = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 107, b: 0 } } }).jpeg().toBuffer();
    const favForm = new FormData();
    favForm.append('asset', new Blob([jpgFav], { type: 'image/jpeg' }), 'gh-fav.jpg');
    const favUp = await fetch(`${baseUrl}/super-admin/design/branding-asset?slot=favicon&_csrf=${encodeURIComponent(designCsrf)}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: cookieHeader(jar) },
      body: favForm,
    });
    assert.equal(favUp.status, 302);
    assert.match(String(favUp.headers.get('location')), /asset_uploaded/);

    // 8. Git-based rollback to v1.1.4 (using backup snapshot created during Git activation)
    const updV115Html = await (await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } })).text();
    const csrfV115 = updV115Html.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const backupId = updV115Html.match(/openRollback\('([^']+)'/)?.[1];
    assert.ok(backupId, 'Expected backup snapshot ID after Git-based v1.1.6 upgrade');

    const rbkRes = await fetch(`${baseUrl}/super-admin/updates/rollback`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: csrfV115,
        backup_id: backupId,
        confirm_rollback: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.ok(rbkRes.status === 200 || rbkRes.status === 302);

    let rolledBack = false;
    for (let i = 0; i < 60; i++) {
      try {
        const updCheck = await fetch(`${baseUrl}/updates`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (updCheck.status === 200 && (await updCheck.text()).includes('v1.1.4')) {
          rolledBack = true;
          break;
        }
      } catch {
        // restarting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(rolledBack, true, 'Failed to roll back to v1.1.4 after Git upgrade');

    // 9. Git-based reinstallation of v1.1.6 from v1.1.4 + data preservation check
    let updReHtml = '';
    for (let i = 0; i < 40; i++) {
      const r = await fetch(`${baseUrl}/updates`, { headers: { cookie: cookieHeader(jar) } });
      if (r.status === 200) {
        updReHtml = await r.text();
        if (!updReHtml.includes('Server maintenance')) break;
      }
      await new Promise((r2) => setTimeout(r2, 250));
    }
    const csrfRe = updReHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const dl2 = await fetch(`${baseUrl}/updates/git/download`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: csrfRe }),
    });
    const dl2Json = (await dl2.json()) as { ok: boolean; release?: { releaseId: string } };
    assert.equal(dl2.status, 200, `Re-download failed: ${JSON.stringify(dl2Json)}`);
    await fetch(`${baseUrl}/updates/git/activate`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: csrfRe,
        release_id: dl2Json.release!.releaseId,
        action: 'now',
        confirm_activate: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });

    let reinstalled = false;
    for (let i = 0; i < 60; i++) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200) {
          const body = await sa.text();
          if (body.includes(`v${CMS_VERSION}`) && body.includes('GitHub Upgrade Org') && body.includes('owner@gh.test')) {
            reinstalled = true;
            break;
          }
        }
      } catch {
        // restarting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(reinstalled, true, 'Failed to reinstall v1.1.6 via Git updater after rollback');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
    });
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});
