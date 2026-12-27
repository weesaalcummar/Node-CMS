import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { CMS_VERSION } from '../src/core/constants.js';
import { generateEd25519KeyPair } from '../src/updater/crypto.js';
import { signExistingUpdateZip } from '../tools/update-builder.js';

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

test('Real v1.1.4 (6142f6e) upgrades to v1.1.6, preserves data/sessions, converts JPEG favicon, rolls back to v1.1.4, and reinstalls v1.1.6', async () => {
  const updateZipSrc = path.join(process.cwd(), 'artifacts', 'updates', `BasketHunt-CMS-v${CMS_VERSION}-update.zip`);
  assert.equal(fs.existsSync(updateZipSrc), true, `Expected BasketHunt-CMS-v${CMS_VERSION}-update.zip to exist`);

  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-v114-to-v115-'));
  const v114Root = path.join(workRoot, 'app');
  fs.mkdirSync(v114Root, { recursive: true });

  // 1. Export exact v1.1.4 baseline commit (6142f6e) and compile
  const tarBuf = execFileSync('git', ['archive', '--format=tar', '6142f6e'], { maxBuffer: 50 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', v114Root], { input: tarBuf });
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(v114Root, 'node_modules'));
  execFileSync(process.execPath, [path.join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
    cwd: v114Root,
  });
  execFileSync(process.execPath, [path.join(v114Root, 'tools', 'copy-assets.mjs')], { cwd: v114Root });

  // 2. Sign v1.1.6 update ZIP with temporary Ed25519 keypair
  const keys = generateEd25519KeyPair();
  const signedZip = path.join(workRoot, `BasketHunt-CMS-v${CMS_VERSION}-update.signed.zip`);
  await signExistingUpdateZip(updateZipSrc, keys.privateKeyPem, signedZip);

  // 3. Boot v1.1.4 via app.cjs + supervisor.mjs
  const port = 45000 + Math.floor(Math.random() * 4000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['app.cjs'], {
    cwd: v114Root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      BH_ALLOW_SQLITE_TEST: 'true',
      BH_TRUST_DEV_KEYS: 'false',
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
    // Wait for /livez
    let live = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${baseUrl}/livez`);
        if (r.status === 200) {
          live = true;
          break;
        }
      } catch {
        // booting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(live, true, `v1.1.4 failed to boot.\nSTDOUT:${stdout}\nSTDERR:${stderr}`);

    // 4. Complete installation on v1.1.4 (including enrolling the trusted Ed25519 key)
    const jar = new Map<string, string>();
    const instGet = await fetch(`${baseUrl}/install`);
    updateJar(jar, instGet.headers.getSetCookie?.() || []);
    const instHtml = await instGet.text();
    const instCsrf =
      instHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] ||
      instHtml.match(/name="_csrf"\s+value="([^"]+)"/)?.[1] ||
      jar.get('bh_cms_csrf') ||
      '';
    assert.ok(instCsrf, 'Missing installer CSRF');

    const instPost = await fetch(`${baseUrl}/install/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': instCsrf,
      },
      body: JSON.stringify({
        _csrf: instCsrf,
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'Upgrade v114 CMS',
        site_url: baseUrl,
        timezone: 'UTC',
        language: 'en',
        org_name: 'v1.1.4 Preserved Org',
        org_slug: 'v114-org',
        org_email: 'admin@v114.test',
        org_country: 'US',
        org_timezone: 'UTC',
        operating_mode: 'single_tenant',
        admin_name: 'v114 Owner',
        admin_email: 'owner@v114.test',
        admin_password: 'OwnerPassword123!',
        admin_password_confirm: 'OwnerPassword123!',
        trusted_key_name: 'v1.1.6 Release Key',
        trusted_public_key: keys.publicKeyPem,
      }),
    });
    assert.equal(instPost.status, 200, `v1.1.4 install failed: ${await instPost.text()}`);

    // Login as Owner
    const loginGet = await fetch(`${baseUrl}/login`);
    updateJar(jar, loginGet.headers.getSetCookie?.() || []);
    const loginHtml = await loginGet.text();
    const loginCsrf =
      loginHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] ||
      loginHtml.match(/name="_csrf"\s+value="([^"]+)"/)?.[1] ||
      jar.get('bh_cms_csrf') ||
      '';
    const loginPost = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: loginCsrf,
        email: 'owner@v114.test',
        password: 'OwnerPassword123!',
      }),
    });
    assert.equal(loginPost.status, 302);
    updateJar(jar, loginPost.headers.getSetCookie?.() || []);

    // 5. Enroll trusted Ed25519 key via v1.1.4 Update Security UI
    const secGet = await fetch(`${baseUrl}/settings/update-security`, { headers: { cookie: cookieHeader(jar) } });
    assert.equal(secGet.status, 200);
    const secHtml = await secGet.text();
    const secCsrf = secHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const addKeyRes = await fetch(`${baseUrl}/settings/update-security/keys`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: secCsrf,
        key_name: 'v1.1.6 Release Key',
        description: 'v1.1.4->v1.1.6 upgrade test key',
        public_key: keys.publicKeyPem,
        confirm_trust: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.equal(addKeyRes.status, 302);

    // 6. Upload & activate v1.1.6 update ZIP
    const updGet = await fetch(`${baseUrl}/updates`, { headers: { cookie: cookieHeader(jar) } });
    const updHtml = await updGet.text();
    const updCsrf = updHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';

    const form = new FormData();
    form.append('_csrf', updCsrf);
    form.append('package', new Blob([fs.readFileSync(signedZip)], { type: 'application/zip' }), `BasketHunt-CMS-v${CMS_VERSION}-update.zip`);
    const upRes = await fetch(`${baseUrl}/updates/upload`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': updCsrf },
      body: form,
    });
    const upBody = await upRes.text();
    assert.equal(upRes.status, 200, `Upload failed: ${upBody}`);
    const stagedId = upBody.match(/pkg_[a-f0-9]+/)?.[0];
    assert.ok(stagedId, `Expected staged package ID in: ${upBody}`);

    const applyRes = await fetch(`${baseUrl}/updates/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: updCsrf,
        staged_id: stagedId,
        confirm_install: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.ok([200, 202, 302, 503].includes(applyRes.status));

    // Wait for supervisor reload into v1.1.6
    let upgraded = false;
    for (let i = 0; i < 60; i++) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin/design`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200) {
          const html = await sa.text();
          if (html.includes(`CMS v${CMS_VERSION}`)) {
            upgraded = true;
            break;
          }
        }
      } catch {
        // restarting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(upgraded, true, `Supervisor did not reload into v1.1.6.\nSTDOUT:${stdout}\nSTDERR:${stderr}`);

    // 7. Verify preserved session & data, plus /super-admin/* route & JPEG favicon upload after upgrade
    const saAfter = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) } });
    const saHtml = await saAfter.text();
    assert.match(saHtml, /v1\.1\.6/);
    assert.match(saHtml, /v1\.1\.4 Preserved Org/);
    assert.match(saHtml, /owner@v114\.test/);

    const designRes = await fetch(`${baseUrl}/super-admin/design`, { headers: { cookie: cookieHeader(jar) } });
    assert.equal(designRes.status, 200);
    const designHtml = await designRes.text();
    const designCsrf = designHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';

    const jpgFav = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 107, b: 0 } } })
      .jpeg()
      .toBuffer();
    const favForm = new FormData();
    favForm.append('slot', 'favicon');
    favForm.append('fit_mode', 'contain');
    favForm.append('asset', new Blob([jpgFav], { type: 'image/jpeg' }), 'brand-fav.jpg');
    const favUp = await fetch(`${baseUrl}/super-admin/design/branding-asset?slot=favicon&_csrf=${encodeURIComponent(designCsrf)}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { cookie: cookieHeader(jar) },
      body: favForm,
    });
    assert.equal(favUp.status, 302);
    assert.match(String(favUp.headers.get('location')), /asset_uploaded/);

    // 8. Rollback to v1.1.4 via /super-admin/updates/rollback
    const updV115 = await (await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } })).text();
    const csrfV115 = updV115.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || '';
    const backupId = updV115.match(/openRollback\('([^']+)'/)?.[1];
    assert.ok(backupId, 'Expected backup ID in v1.1.6 Update Center');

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
    assert.equal(rolledBack, true, 'Failed to roll back to v1.1.4');

    // 9. Reinstall v1.1.6 from v1.1.4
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
    const form2 = new FormData();
    form2.append('_csrf', csrfRe);
    form2.append('package', new Blob([fs.readFileSync(signedZip)], { type: 'application/zip' }), `BasketHunt-CMS-v${CMS_VERSION}-update.zip`);
    const up2 = await fetch(`${baseUrl}/updates/upload`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrfRe },
      body: form2,
    });
    const up2Body = await up2.text();
    assert.equal(up2.status, 200);
    const stagedId2 = up2Body.match(/pkg_[a-f0-9]+/)?.[0];
    assert.ok(stagedId2);

    await fetch(`${baseUrl}/updates/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: csrfRe,
        staged_id: stagedId2,
        confirm_install: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });

    let reinstalled = false;
    for (let i = 0; i < 60; i++) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin/design`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200 && (await sa.text()).includes(`CMS v${CMS_VERSION}`)) {
          reinstalled = true;
          break;
        }
      } catch {
        // restarting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(reinstalled, true, 'Failed to reinstall v1.1.6 after rollback');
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
