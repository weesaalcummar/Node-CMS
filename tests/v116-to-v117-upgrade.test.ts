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

test(`v1.1.6 (2a05c4f) upgrades to v${CMS_VERSION} via Git updater, invalidates CSS/JS, optimizes existing images, rolls back & reinstalls`, async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v116-to-v117-'));
  const appRoot = path.join(workRoot, 'app');
  const bareRepo = path.join(workRoot, 'remote.git');
  const repoWork = path.join(workRoot, 'repo-work');
  const prodStage = path.join(workRoot, 'prod-stage');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(repoWork, { recursive: true });

  // 1. Export exact v1.1.6 baseline commit (2a05c4f) and compile
  const tarBuf = execFileSync('git', ['archive', '--format=tar', '2a05c4f'], { maxBuffer: 50 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', appRoot], { input: tarBuf });
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(appRoot, 'node_modules'));
  execFileSync(process.execPath, [path.join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
    cwd: appRoot,
  });
  execFileSync(process.execPath, [path.join(appRoot, 'tools', 'copy-assets.mjs')], { cwd: appRoot });

  // 2. Prepare candidate v1.1.7 production tree and push to isolated bare git repo on 'production'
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

  // Initialize git origin on appRoot pointing to bareRepo for git_remote testing
  execFileSync('git', ['init'], { cwd: appRoot });
  execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: appRoot });

  // 3. Boot v1.1.6 under supervisor on an ephemeral port
  const port = 43500 + Math.floor(Math.random() * 1000);
  const spawnSupervisor = () =>
    spawn(process.execPath, ['app.cjs'], {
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
  let child = spawnSupervisor();
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d) => (stdout += d.toString()));
  child.stderr?.on('data', (d) => (stderr += d.toString()));

  const baseUrl = `http://127.0.0.1:${port}`;
  const jar = new Map<string, string>();

  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${baseUrl}/livez`);
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // booting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(ready, true, `v1.1.6 failed to start.\nSTDOUT:${stdout}\nSTDERR:${stderr}`);

    // Install v1.1.6
    const instGet = await fetch(`${baseUrl}/install`);
    updateJar(jar, instGet.headers.getSetCookie?.() || instGet.headers.get('set-cookie') || undefined);
    const instHtml = await instGet.text();
    const installCsrf =
      instHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || jar.get('bh_cms_csrf') || '';
    const installRes = await fetch(`${baseUrl}/install/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': installCsrf },
      body: JSON.stringify({
        _csrf: installCsrf,
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'Upgrade v116 Org',
        site_url: baseUrl,
        timezone: 'UTC',
        language: 'en',
        org_name: 'Upgrade v116 Org',
        org_slug: 'upgrade-v116',
        org_email: 'admin@v116.test',
        org_country: 'US',
        org_timezone: 'UTC',
        operating_mode: 'single_tenant',
        admin_name: 'Owner',
        admin_email: 'owner@v116.test',
        admin_password: 'OwnerPassword123!',
        admin_password_confirm: 'OwnerPassword123!',
      }),
    });
    assert.equal(installRes.status, 200);

    // Login
    const loginPage = await fetch(`${baseUrl}/login`);
    updateJar(jar, loginPage.headers.getSetCookie?.() || loginPage.headers.get('set-cookie') || undefined);
    const loginHtml = await loginPage.text();
    const loginCsrf =
      loginHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || jar.get('bh_cms_csrf') || '';
    const loginPost = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: loginCsrf, email: 'owner@v116.test', password: 'OwnerPassword123!' }),
    });
    assert.equal(loginPost.status, 302);
    updateJar(jar, loginPost.headers.getSetCookie?.() || loginPost.headers.get('set-cookie') || undefined);

    // Upload an existing JPEG on v1.1.6 before upgrading
    const mediaPage = await fetch(`${baseUrl}/super-admin/media`, { headers: { cookie: cookieHeader(jar) } });
    const mediaCsrf = (await mediaPage.text()).match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const jpgBuf = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 240, g: 120, b: 30 } } })
      .jpeg({ quality: 90 })
      .toBuffer();
    const mediaForm = new FormData();
    mediaForm.append('file', new Blob([jpgBuf], { type: 'image/jpeg' }), 'legacy-v116.jpg');
    const mediaUp = await fetch(`${baseUrl}/super-admin/media/upload?_csrf=${encodeURIComponent(mediaCsrf)}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: cookieHeader(jar) },
      body: mediaForm,
    });
    assert.equal(mediaUp.status, 302);
    const loc = String(mediaUp.headers.get('location') || '');
    const uploadedFileId = new URL(loc, baseUrl).searchParams.get('selected');
    assert.ok(uploadedFileId, 'Expected uploaded file_id from v1.1.6 media upload');

    // Configure git_remote pointing to bareRepo & check + download + activate v1.1.7
    const updHtml = await (await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } })).text();
    const updCsrf = updHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const authSave = await fetch(`${baseUrl}/super-admin/updates/git/auth`, {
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
    const chk = await fetch(`${baseUrl}/super-admin/updates/git/check`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: updCsrf }),
    });
    assert.equal(chk.status, 200);
    const chkJson = (await chk.json()) as { state: { lastCheckStatus: string } };
    assert.equal(chkJson.state.lastCheckStatus, 'update_available');

    const dl = await fetch(`${baseUrl}/super-admin/updates/git/download`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: updCsrf }),
    });
    const dlJson = (await dl.json()) as { ok: boolean; release?: { releaseId: string } };
    assert.equal(dl.status, 200, `Download failed: ${JSON.stringify(dlJson)}`);
    assert.ok(dlJson.release?.releaseId);

    const act = await fetch(`${baseUrl}/super-admin/updates/git/activate`, {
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
    assert.equal(act.status, 302);

    // Wait for supervisor reload into v1.1.7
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
      } catch {
        // restarting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(upgradedHtml.includes(`v${CMS_VERSION}`), `Did not upgrade to v${CMS_VERSION}.\nSTDOUT:${stdout}\nSTDERR:${stderr}`);

    // Verify release-aware CSS & JS cache invalidation (/cms-assets/<fingerprint>/...)
    assert.match(upgradedHtml, /\/cms-assets\/[^"']+\/css\/baskethunt\.css/);
    assert.match(upgradedHtml, /\/cms-assets\/[^"']+\/js\/cms\.js/);

    // Verify existing v1.1.6 JPEG image can now be served as optimized WebP variant on v1.1.7
    const varRes = await fetch(`${baseUrl}/media/preview/${uploadedFileId}?variant=grid_320`, {
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(varRes.status, 200);
    assert.equal(varRes.headers.get('content-type'), 'image/webp');

    // Verify Update Center completion (no pending progress tracker at 100%)
    const updV117 = await (await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } })).text();
    assert.doesNotMatch(updV117, /<strong>Update Progress<\/strong>/);

    // Verify root dist/views/errors/maintenance.njk was synced to redesigned v1.1.7 template
    const syncedMaint = fs.readFileSync(path.join(appRoot, 'dist', 'views', 'errors', 'maintenance.njk'), 'utf8');
    assert.match(syncedMaint, /We're making BasketHunt better\./);

    // Perform the documented one-time supervisor process restart (retaining existing v1.1.6 root supervisor.mjs)
    // so the root supervisor picks up the synced redesigned maintenance.njk from disk, then verify deterministic HTTP 503 during rollback restart
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    child = spawnSupervisor();
    let restartedReady = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`${baseUrl}/livez`);
        if (res.status === 200) {
          restartedReady = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(restartedReady, true, 'Supervisor failed to come back after one-time restart');

    // Trigger rollback to v1.1.6 and deterministically capture HTTP 503 maintenance page during restart
    const csrfV117 = updV117.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const backupId = updV117.match(/openRollback\('([^']+)'/)?.[1] || '';
    assert.ok(backupId, 'Expected backup snapshot ID after v1.1.6 -> v1.1.7 upgrade');

    let observed503 = false;
    let stopProbing = false;
    const probeStatuses = new Set<number>();
    const probeLoop = (async () => {
      while (!stopProbing) {
        try {
          const maintProbe = await fetch(`${baseUrl}/`, { redirect: 'manual', headers: { connection: 'close' } });
          probeStatuses.add(maintProbe.status);
          if (maintProbe.status === 503) {
            const maintBody = await maintProbe.text();
            assert.match(maintBody, /We're making BasketHunt better\./);
            assert.doesNotMatch(maintBody, /Server maintenance/);
            observed503 = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 5));
      }
    })();

    const rbkRes = await fetch(`${baseUrl}/super-admin/updates/rollback`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: csrfV117,
        backup_id: backupId,
        confirm_rollback: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.ok(rbkRes.status === 302 || rbkRes.status === 200, `Unexpected rollback status: ${rbkRes.status}`);

    let rolledBack = false;
    for (let i = 0; i < 60; i++) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200 && (await sa.text()).includes('v1.1.6')) {
          rolledBack = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    stopProbing = true;
    await probeLoop;
    assert.equal(observed503, true, `Expected HTTP 503 maintenance response during restart; observed statuses: ${[...probeStatuses].join(',')}`);
    assert.equal(rolledBack, true, 'Failed to roll back from v1.1.7 to v1.1.6');
    await new Promise((r) => setTimeout(r, 500));

    // Reinstall v1.1.7 from rolled-back v1.1.6
    let updBackHtml = '';
    for (let i = 0; i < 40; i++) {
      const r = await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } });
      if (r.status === 200) {
        updBackHtml = await r.text();
        if (updBackHtml.includes('name="csrf-token"')) break;
      }
      await new Promise((r2) => setTimeout(r2, 250));
    }
    const csrfBack = updBackHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    assert.ok(csrfBack, 'Expected CSRF token on rolled-back v1.1.6 Update Center');
    await fetch(`${baseUrl}/super-admin/updates/git/check`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: csrfBack }),
    });
    const dlBack = await fetch(`${baseUrl}/super-admin/updates/git/download`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar) },
      body: new URLSearchParams({ _csrf: csrfBack }),
    });
    const dlBackJson = (await dlBack.json()) as { ok: boolean; release?: { releaseId: string } };
    assert.equal(dlBack.status, 200);
    const actBack = await fetch(`${baseUrl}/super-admin/updates/git/activate`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: csrfBack,
        release_id: dlBackJson.release?.releaseId || '',
        action: 'now',
        confirm_activate: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.equal(actBack.status, 302);
    assert.match(String(actBack.headers.get('location') || ''), /git_activated/, `Unexpected actBack redirect: ${actBack.headers.get('location')}`);

    let reinstalled = false;
    for (let i = 0; i < 60; i++) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200) {
          const text = await sa.text();
          if (text.includes(`v${CMS_VERSION}`) && text.includes('Upgrade v116 Org')) {
            reinstalled = true;
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(reinstalled, true, 'Failed to reinstall v1.1.7 after rollback');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
});
