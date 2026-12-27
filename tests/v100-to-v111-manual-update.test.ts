import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { generateEd25519KeyPair } from '../src/updater/crypto.js';
import { signExistingUpdateZip } from '../tools/update-builder.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitForHttp(url: string, expectStatus: number, timeoutMs = 15_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual' });
      if (res.status === expectStatus) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url} -> ${expectStatus} (lastErr=${String(lastErr)})`);
}

function extractCookies(res: Response, jar: Map<string, string>): void {
  const setCookies = res.headers.getSetCookie?.() || [];
  for (const sc of setCookies) {
    const pair = sc.split(';')[0] || '';
    const eq = pair.indexOf('=');
    if (eq > 0) {
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

test('Real v1.0.0 (v14-build) upgrades to current release via manual signed ZIP with restricted PATH, rolls back to v1.0.0, and reinstalls', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
  const targetVersion = pkg.version;
  const updateZipSrc = path.join(process.cwd(), 'artifacts', 'updates', `BasketHunt-CMS-v${targetVersion}-update.zip`);
  assert.equal(fs.existsSync(updateZipSrc), true, `Expected ${updateZipSrc} to exist`);

  const workRoot = createTempDir('bh-v100-e2e-');
  const v100AppRoot = path.join(workRoot, 'v100-app');
  fs.mkdirSync(v100AppRoot, { recursive: true });

  // 1. Export real v1.0.0 (v14-build) source into isolated directory and build it
  const tarBuf = execFileSync('git', ['archive', '--format=tar', 'v14-build'], { maxBuffer: 50 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '-C', v100AppRoot], { input: tarBuf });
  // Reuse current node_modules (without tar-stream needing to be in v100AppRoot: link it, and remove tar-stream from linked copy? No, link only prod deps without tar-stream!)
  fs.symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(v100AppRoot, 'node_modules'));
  execFileSync(process.execPath, [path.join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
    cwd: v100AppRoot,
  });
  execFileSync(process.execPath, [path.join(v100AppRoot, 'tools', 'copy-assets.mjs')], { cwd: v100AppRoot });
  // Remove symlinked node_modules and replace with real copy WITHOUT tar-stream to prove v1.1.1 brings its own tar-stream
  fs.unlinkSync(path.join(v100AppRoot, 'node_modules'));
  fs.mkdirSync(path.join(v100AppRoot, 'node_modules'), { recursive: true });
  for (const mod of fs.readdirSync(path.join(process.cwd(), 'node_modules'))) {
    if (mod === 'tar-stream' || mod === '.bin') continue;
    fs.symlinkSync(path.join(process.cwd(), 'node_modules', mod), path.join(v100AppRoot, 'node_modules', mod));
  }

  // 2. Sign a test copy of BasketHunt-CMS-v1.1.1-update.zip with a temporary Ed25519 keypair
  const keys = generateEd25519KeyPair();
  const signedZip = path.join(workRoot, 'BasketHunt-CMS-v1.1.1-update.signed.zip');
  await signExistingUpdateZip(updateZipSrc, keys.privateKeyPem, signedZip);

  // 3. Boot OLD v1.0.0 app.cjs + supervisor.mjs with restricted PATH (no tar, no git, no npm)
  const port = 41000 + Math.floor(Math.random() * 4000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['app.cjs'], {
    cwd: v100AppRoot,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      BH_ALLOW_SQLITE_TEST: 'true',
      BH_TRUST_DEV_KEYS: 'false',
      HOST: '127.0.0.1',
      PORT: String(port),
      PATH: '/nonexistent',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d) => (stdout += d.toString()));
  child.stderr?.on('data', (d) => (stderr += d.toString()));

  try {
    await waitForHttp(`${baseUrl}/livez`, 200, 15_000);

    // 4. Complete installation wizard on v1.0.0 (including trusted public key enrollment)
    const jar = new Map<string, string>();
    const installPage = await fetch(`${baseUrl}/install`);
    extractCookies(installPage, jar);
    const installHtml = await installPage.text();
    const csrfMatch =
      installHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/) ||
      installHtml.match(/name="_csrf"\s+value="([a-f0-9]+)"/);
    const installCsrf = csrfMatch?.[1] || jar.get('bh_cms_csrf');
    assert.ok(installCsrf, 'Expected installer CSRF token');

    const installPayload = {
      _csrf: installCsrf,
      db_driver: 'sqlite',
      db_prefix: 'bh_',
      site_name: 'Legacy v1.0.0 Org',
      site_url: baseUrl,
      timezone: 'UTC',
      language: 'en',
      org_name: 'Legacy v1.0.0 Org',
      org_slug: 'legacy-v100-org',
      org_email: 'admin@legacy-v100.test',
      org_country: 'US',
      org_timezone: 'UTC',
      operating_mode: 'multi_tenant',
      admin_name: 'Legacy Owner',
      admin_email: 'owner@legacy-v100.test',
      admin_password: 'OwnerPassword123!',
      admin_password_confirm: 'OwnerPassword123!',
      trusted_key_name: 'Test Release Key',
      trusted_public_key: keys.publicKeyPem,
    };

    const installRes = await fetch(`${baseUrl}/install/execute`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': installCsrf,
      },
      body: JSON.stringify(installPayload),
    });
    assert.equal(installRes.status, 200, `Install failed: ${await installRes.text()}`);

    // 5. Log in as Super Admin on v1.0.0
    const loginGet = await fetch(`${baseUrl}/login`);
    extractCookies(loginGet, jar);
    const loginHtml = await loginGet.text();
    const loginCsrf =
      loginHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] ||
      loginHtml.match(/name="_csrf"\s+value="([a-f0-9]+)"/)?.[1] ||
      jar.get('bh_cms_csrf');
    assert.ok(loginCsrf, 'Expected login CSRF token');

    const loginRes = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        _csrf: loginCsrf,
        email: 'owner@legacy-v100.test',
        password: 'OwnerPassword123!',
      }),
    });
    extractCookies(loginRes, jar);
    assert.equal(loginRes.status, 302);

    // 5b. Enroll the trusted Ed25519 public key via Update Security UI
    const secGet = await fetch(`${baseUrl}/settings/update-security`, { headers: { cookie: cookieHeader(jar) } });
    assert.equal(secGet.status, 200);
    const secHtml = await secGet.text();
    const secCsrf = secHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1];
    assert.ok(secCsrf, 'Expected Update Security CSRF token');

    const addKeyRes = await fetch(`${baseUrl}/settings/update-security/keys`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        _csrf: secCsrf,
        key_name: 'Test Release Key',
        description: 'E2E test signing key',
        public_key: keys.publicKeyPem,
        confirm_trust: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.equal(addKeyRes.status, 302, `Add key failed: ${addKeyRes.status} ${await addKeyRes.text()}`);

    // 6. Upload BasketHunt-CMS-v1.1.1-update.zip to v1.0.0 /updates/upload
    const updatesGet = await fetch(`${baseUrl}/updates`, { headers: { cookie: cookieHeader(jar) } });
    assert.equal(updatesGet.status, 200);
    const updatesHtml = await updatesGet.text();
    const updatesCsrf = updatesHtml.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1];
    assert.ok(updatesCsrf, 'Expected updates CSRF token');

    const form = new FormData();
    form.append('_csrf', updatesCsrf);
    form.append('package', new Blob([fs.readFileSync(signedZip)], { type: 'application/zip' }), 'BasketHunt-CMS-v1.1.1-update.zip');

    const uploadRes = await fetch(`${baseUrl}/updates/upload`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        cookie: cookieHeader(jar),
        'x-csrf-token': updatesCsrf,
      },
      body: form,
    });
    const uploadHtml = await uploadRes.text();
    assert.equal(uploadRes.status, 200, `Upload failed: ${uploadHtml}`);
    const stagedId = uploadHtml.match(/pkg_[a-f0-9]+/)?.[0];
    assert.ok(stagedId, `Expected stagedId in upload HTML: ${uploadHtml.slice(0, 400)}`);
    assert.ok(uploadHtml.includes(targetVersion), `Expected ${targetVersion} in upload HTML`);

    // 7. Activate v1.1.1 update on v1.0.0 and let v1.0.0 supervisor reload into releases/1.1.1
    const applyRes = await fetch(`${baseUrl}/updates/install`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        _csrf: updatesCsrf,
        staged_id: stagedId,
        confirm_install: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.ok(applyRes.status === 200 || applyRes.status === 202 || applyRes.status === 302, `Apply failed: ${applyRes.status} ${await applyRes.text()}`);

    // Wait for supervisor to finish reloading into v1.1.1
    let upgraded = false;
    const reloadDeadline = Date.now() + 20_000;
    while (Date.now() < reloadDeadline) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200) {
          const html = await sa.text();
          if (html.includes(`v${targetVersion}`)) {
            upgraded = true;
            break;
          }
        }
      } catch {
        // Reloading
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(upgraded, true, `Supervisor did not reload into v1.1.1.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);

    // 8. Verify v1.1.1 routes & preserved data
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    const modRes = await fetch(`${baseUrl}/super-admin/modules`, { headers: { cookie: cookieHeader(jar) } });
    assert.equal(modRes.status, 200);
    const updRes = await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } });
    assert.equal(updRes.status, 200);
    const saRes = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) } });
    const saHtml = await saRes.text();
    assert.ok(saHtml.includes(`v${targetVersion}`));
    assert.match(saHtml, /Legacy v1\.0\.0 Org/);
    assert.match(saHtml, /owner@legacy-v100\.test/);

    // Verify tar-stream is importable from releases/<targetVersion>
    assert.equal(fs.existsSync(path.join(v100AppRoot, 'releases', targetVersion, 'node_modules', 'tar-stream', 'package.json')), true);

    // 9. Roll back to v1.0.0 via backup
    const updHtml2 = await (await fetch(`${baseUrl}/super-admin/updates`, { headers: { cookie: cookieHeader(jar) } })).text();
    const csrf2 = updHtml2.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1];
    assert.ok(csrf2);
    const backupMatch = updHtml2.match(/openRollback\('([^']+)'/);
    assert.ok(backupMatch, 'Expected backup ID in Update Center');
    const backupId = backupMatch[1]!;

    const rbkRes = await fetch(`${baseUrl}/super-admin/updates/rollback`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        _csrf: csrf2,
        backup_id: backupId,
        confirm_rollback: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.ok(rbkRes.status === 200 || rbkRes.status === 302, `Rollback failed: ${rbkRes.status} ${await rbkRes.text()}`);
    if (rbkRes.status === 302) {
      assert.match(rbkRes.headers.get('location') || '', /rollback_done/, `Unexpected rollback redirect: ${rbkRes.headers.get('location')}`);
    }

    // Verify current-release.json switched back to 1.0.0 and supervisor serves v1.0.0
    const ptrAfterRbk = JSON.parse(fs.readFileSync(path.join(v100AppRoot, 'current-release.json'), 'utf8')) as { activeVersion?: string };
    assert.equal(ptrAfterRbk.activeVersion, '1.0.0');

    let rolledBack = false;
    const rbkDeadline = Date.now() + 15_000;
    while (Date.now() < rbkDeadline) {
      try {
        const saCheck = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        const rootDash = await fetch(`${baseUrl}/`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (saCheck.status === 404 && rootDash.status === 200) {
          const html = await rootDash.text();
          if (html.includes('v1.0.0')) {
            rolledBack = true;
            break;
          }
        }
      } catch {
        // Reloading
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(rolledBack, true, 'Supervisor did not reload back into v1.0.0 after rollback');

    // 10. Reinstall v1.1.1 cleanly (wait briefly for post-rollback reload to settle)
    let upd3Html = '';
    const settleDeadline = Date.now() + 10_000;
    while (Date.now() < settleDeadline) {
      const r = await fetch(`${baseUrl}/updates`, { headers: { cookie: cookieHeader(jar) } });
      if (r.status === 200) {
        upd3Html = await r.text();
        if (!upd3Html.includes('Server maintenance')) break;
      }
      await new Promise((r2) => setTimeout(r2, 250));
    }
    const csrf3 = upd3Html.match(/name="csrf-token"\s+content="([a-f0-9]+)"/)?.[1] || csrf2;
    const form2 = new FormData();
    form2.append('_csrf', csrf3);
    form2.append('package', new Blob([fs.readFileSync(signedZip)], { type: 'application/zip' }), 'BasketHunt-CMS-v1.1.1-update.zip');
    const up2 = await fetch(`${baseUrl}/updates/upload`, {
      method: 'POST',
      headers: { accept: 'application/json', cookie: cookieHeader(jar), 'x-csrf-token': csrf3 },
      body: form2,
    });
    const up2Html = await up2.text();
    assert.equal(up2.status, 200);
    const stagedId2 = up2Html.match(/pkg_[a-f0-9]+/)?.[0];
    assert.ok(stagedId2);
    const apply2 = await fetch(`${baseUrl}/updates/install`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(jar) },
      body: new URLSearchParams({
        _csrf: csrf3,
        staged_id: stagedId2,
        confirm_install: 'yes',
        confirm_password: 'OwnerPassword123!',
      }),
    });
    assert.ok(
      apply2.status === 200 || apply2.status === 202 || apply2.status === 302 || apply2.status === 503,
      `Reinstall failed: ${apply2.status} ${await apply2.text()}`
    );

    let reinstalled = false;
    const reDeadline = Date.now() + 15_000;
    while (Date.now() < reDeadline) {
      try {
        const sa = await fetch(`${baseUrl}/super-admin`, { headers: { cookie: cookieHeader(jar) }, redirect: 'manual' });
        if (sa.status === 200 && (await sa.text()).includes(`v${targetVersion}`)) {
          reinstalled = true;
          break;
        }
      } catch {
        // Reloading
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(reinstalled, true, 'Reinstallation of v1.1.1 failed after rollback');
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
