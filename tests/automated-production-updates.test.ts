import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTemplateDirs(destRoot: string): void {
  fs.cpSync(path.join(process.cwd(), 'views'), path.join(destRoot, 'views'), { recursive: true });
  fs.cpSync(path.join(process.cwd(), 'public'), path.join(destRoot, 'public'), { recursive: true });
  fs.mkdirSync(path.join(destRoot, 'shared'), { recursive: true });
}

function createFakeRemoteProductionRepo(remoteBareDir: string, workDir: string, commitMsg: string, buildMarker: string): string {
  if (!fs.existsSync(path.join(remoteBareDir, 'HEAD'))) {
    fs.mkdirSync(remoteBareDir, { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'production', remoteBareDir], { stdio: 'ignore' });
  }
  const cloneDir = path.join(workDir, `push_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);
  execFileSync('git', ['clone', remoteBareDir, cloneDir], { stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test Bot'], { cwd: cloneDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: cloneDir });
  try {
    execFileSync('git', ['checkout', '-b', 'production'], { cwd: cloneDir, stdio: 'ignore' });
  } catch {
    execFileSync('git', ['checkout', 'production'], { cwd: cloneDir, stdio: 'ignore' });
  }

  // Copy compiled runtime structure
  fs.cpSync(path.join(process.cwd(), 'dist'), path.join(cloneDir, 'dist'), { recursive: true });
  fs.cpSync(path.join(process.cwd(), 'bootstrap'), path.join(cloneDir, 'bootstrap'), { recursive: true });
  fs.copyFileSync(path.join(process.cwd(), 'app.cjs'), path.join(cloneDir, 'app.cjs'));
  fs.copyFileSync(path.join(process.cwd(), 'ecosystem.config.cjs'), path.join(cloneDir, 'ecosystem.config.cjs'));
  fs.copyFileSync(path.join(process.cwd(), 'package.json'), path.join(cloneDir, 'package.json'));
  fs.copyFileSync(path.join(process.cwd(), 'package-lock.json'), path.join(cloneDir, 'package-lock.json'));
  fs.writeFileSync(path.join(cloneDir, 'VERSION'), '1.0.0\n');
  fs.writeFileSync(
    path.join(cloneDir, 'BUILD-INFO.json'),
    JSON.stringify(
      {
        product: 'baskethunt-cms',
        version: '1.0.0',
        commitSha: `src_${buildMarker}`,
        buildTimestampUtc: new Date().toISOString(),
        marker: buildMarker,
      },
      null,
      2
    )
  );
  fs.writeFileSync(path.join(cloneDir, 'DEPLOYMENT.md'), `# Release ${buildMarker}\n`);

  execFileSync('git', ['add', '-A'], { cwd: cloneDir });
  execFileSync('git', ['commit', '-m', commitMsg], { cwd: cloneDir, stdio: 'ignore' });
  execFileSync('git', ['push', '-u', 'origin', 'production'], { cwd: cloneDir, stdio: 'ignore' });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: cloneDir, encoding: 'utf8' }).trim();
  fs.rmSync(cloneDir, { recursive: true, force: true });
  return sha;
}

test('End-to-End Automated Production Updates: download, stage, manual activation, preservation, risky migration gate, rollback, reboot, and same-version builds', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const prevRemote = process.env.BH_GIT_REMOTE_URL;
  const appRoot = createTempDir('bh-e2e-app-');
  const remoteBareDir = createTempDir('bh-e2e-remote-');
  const workDir = createTempDir('bh-e2e-work-');
  copyTemplateDirs(appRoot);

  try {
    process.env.BH_GIT_REMOTE_URL = remoteBareDir;

    // 1-5. Fresh installation + existing DB config + admin + customer records + uploaded files
    let instance = await createCmsApp({ appRoot, consoleLogging: false, skipAutoReload: true });
    let app = instance.app;
    let ctx = instance.ctx;

    const instPage = await app.inject({ method: 'GET', url: '/install' });
    const cookie = instPage.headers['set-cookie'];
    const csrfMatch = instPage.body.match(/name="csrf-token" content="([^"]+)"/);
    const csrf = csrfMatch?.[1] || '';

    const instRes = await app.inject({
      method: 'POST',
      url: '/install/execute',
      headers: {
        cookie: Array.isArray(cookie) ? cookie.map((c) => c.split(';')[0]).join('; ') : String(cookie || ''),
        'x-csrf-token': csrf,
      },
      payload: {
        db_driver: 'sqlite',
        db_prefix: 'bh_',
        site_name: 'Cloud Production Site',
        site_url: 'http://localhost:3000',
        timezone: 'UTC',
        language: 'en',
        org_name: 'Production Customer Org',
        org_slug: 'prod-customer',
        org_email: 'admin@prod-customer.example',
        org_country: 'United States',
        org_timezone: 'UTC',
        operating_mode: 'multi_tenant',
        admin_name: 'Prod Owner',
        admin_email: 'owner@prod-customer.example',
        admin_password: 'ProdPassword123!',
        admin_password_confirm: 'ProdPassword123!',
        update_key_skip: true,
      },
    });
    assert.equal(instRes.statusCode, 200);

    // Record customer data & uploaded file in shared/storage
    const db = ctx.dbManager.get();
    const uploadFile = path.join(ctx.paths.storageDir, 'media', 'customer-logo.txt');
    fs.mkdirSync(path.dirname(uploadFile), { recursive: true });
    fs.writeFileSync(uploadFile, 'PERSISTENT_CUSTOMER_UPLOAD_DATA');
    const savedConfigBefore = fs.readFileSync(ctx.paths.configFile, 'utf8');

    // 6-7. Publish release #1 (same version 1.0.0) to Git remote, check & download without disturbing running app
    const sha1 = createFakeRemoteProductionRepo(remoteBareDir, workDir, 'release build 1', 'build-001');
    const check1 = await ctx.gitReleaseService.checkForUpdates();
    assert.equal(check1.lastCheckStatus, 'update_available');
    assert.equal(check1.availableCommitSha, sha1);

    const staged1 = await ctx.gitReleaseService.downloadAndStageUpdate({ skipNpmInstall: true, actor: 'timer' });
    assert.equal(staged1.status, 'staged');
    assert.equal(staged1.productionCommitSha, sha1);
    assert.ok(staged1.releaseId.startsWith('1.0.0-b'));

    // Running app is STILL untouched (no active pointer change yet)
    assert.equal(ctx.releaseManager.getPointer(), null);
    const livezBefore = await app.inject({ method: 'GET', url: '/livez' });
    assert.equal(livezBefore.statusCode, 200);

    // 8-13. Manual activation + restart/reboot simulation + preservation checks
    const act1 = await ctx.gitReleaseService.activateRelease({
      releaseId: staged1.releaseId,
      actor: 'owner@prod-customer.example',
      skipRestart: true,
    });
    assert.equal(act1.pointer.activeVersion, staged1.releaseId);
    assert.ok(act1.backupId);

    await app.close();
    const rel1Dir = path.join(ctx.paths.releasesRoot, staged1.releaseId);
    instance = await createCmsApp({ appRoot, releaseDir: rel1Dir, consoleLogging: false, skipAutoReload: true });
    app = instance.app;
    ctx = instance.ctx;

    assert.equal(ctx.configStore.isInstalled(), true);
    assert.equal(fs.readFileSync(ctx.paths.configFile, 'utf8'), savedConfigBefore);
    assert.equal(fs.readFileSync(uploadFile, 'utf8'), 'PERSISTENT_CUSTOMER_UPLOAD_DATA');
    const tenantsAfter1 = await ctx.dbManager.get().query<{ name: string }>(`SELECT name FROM ${db.table('tenants')}`);
    assert.equal(tenantsAfter1.rows[0]?.name, 'Production Customer Org');

    // 14. Risky migration gate: destructive/data_transformation migration blocked without approval
    const migEngine = new MigrationEngine(ctx.dbManager.get(), ctx.paths.updateStateDir);
    await assert.rejects(
      () =>
        migEngine.runUp(
          [
            ...ALL_CMS_MIGRATIONS,
            {
              id: '9999_risky_test_migration',
              description: 'Destructive test migration',
              checksum: 'abc123',
              reversible: false,
              classification: 'destructive',
              async up() {},
            },
          ],
          { allowRisky: false }
        ),
      /requires explicit administrative approval/i
    );

    // 17. Second update with the SAME application version (1.0.0) -> distinct releaseId, does not overwrite release #1
    const sha2 = createFakeRemoteProductionRepo(remoteBareDir, workDir, 'release build 2', 'build-002');
    const staged2 = await ctx.gitReleaseService.downloadAndStageUpdate({ skipNpmInstall: true, actor: 'timer' });
    assert.notEqual(staged2.releaseId, staged1.releaseId);
    assert.equal(staged2.productionCommitSha, sha2);
    assert.equal(fs.existsSync(rel1Dir), true);

    const act2 = await ctx.gitReleaseService.activateRelease({
      releaseId: staged2.releaseId,
      actor: 'owner@prod-customer.example',
      skipRestart: true,
    });
    assert.equal(act2.pointer.activeVersion, staged2.releaseId);
    assert.equal(act2.pointer.previousVersion, staged1.releaseId);

    // 15-16. Rollback & server reboot persistence
    const rb = await ctx.gitReleaseService.rollbackRelease({
      actor: 'owner@prod-customer.example',
      skipRestart: true,
    });
    assert.equal(rb.activeVersion, staged1.releaseId);

    // Simulated reboot continues using last active release (staged1)
    await app.close();
    instance = await createCmsApp({ appRoot, releaseDir: rel1Dir, consoleLogging: false, skipAutoReload: true });
    app = instance.app;
    assert.equal(instance.ctx.releaseManager.getActiveVersion(), staged1.releaseId);

    // 18. In-app GitHub auth (encrypted PAT), maintenance mode page, scheduling, and AutoUpdateScheduler tick
    const savedAuth = instance.ctx.gitReleaseService.saveAuthConfig({
      repository: 'weesaalcummar/Node-CMS',
      branch: 'production',
      authMethod: 'pat',
      token: 'ghp_test_token_never_plaintext',
      actor: 'owner@prod-customer.example',
    });
    assert.equal(savedAuth.hasToken, true);
    const rawAuthJson = fs.readFileSync(instance.ctx.gitReleaseService.getAuthConfigPath(), 'utf8');
    assert.equal(rawAuthJson.includes('ghp_test_token_never_plaintext'), false);

    // Branded maintenance page returns 503 when active
    instance.ctx.maintenance.enable('Scheduled Update Test', '1.0.0-test');
    const maintRes = await app.inject({ method: 'GET', url: '/login' });
    assert.equal(maintRes.statusCode, 503);
    assert.match(maintRes.body, /Server maintenance|Scheduled Update in Progress/);
    instance.ctx.maintenance.disable();

    // Schedule, reschedule, cancel, and run scheduler tick
    const sha3 = createFakeRemoteProductionRepo(remoteBareDir, workDir, 'release build 3', 'build-003');
    const staged3 = await instance.ctx.gitReleaseService.downloadAndStageUpdate({ skipNpmInstall: true, actor: 'timer' });
    assert.equal(staged3.productionCommitSha, sha3);

    const pastIso = new Date(Date.now() - 5000).toISOString();
    instance.ctx.gitReleaseService.scheduleUpdate({
      releaseId: staged3.releaseId,
      scheduledAt: pastIso,
      actor: 'owner@prod-customer.example',
    });
    instance.ctx.gitReleaseService.cancelSchedule('owner@prod-customer.example');
    assert.equal(instance.ctx.gitReleaseService.getPolicy().scheduledAt, null);

    instance.ctx.gitReleaseService.scheduleUpdate({
      releaseId: staged3.releaseId,
      scheduledAt: pastIso,
      actor: 'owner@prod-customer.example',
    });
    const tickRes = await instance.ctx.autoUpdateScheduler.runTick();
    assert.equal(tickRes.activated, true);
    assert.equal(instance.ctx.releaseManager.getActiveVersion(), staged3.releaseId);

    await app.close();
  } finally {
    if (prevRemote === undefined) delete process.env.BH_GIT_REMOTE_URL;
    else process.env.BH_GIT_REMOTE_URL = prevRemote;
    fs.rmSync(appRoot, { recursive: true, force: true });
    fs.rmSync(remoteBareDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Super Admin can cancel, schedule across a restart, and bring a staged build forward', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const root = createTempDir('bh-schedule-');
  copyTemplateDirs(root);
  const open = () => createCmsApp({appRoot:root, consoleLogging:false});
  let instance = await open();
  try {
    const password = 'Test-Only-12345!';
    const email = 'owner@example.test';
    const {ctx} = instance;
    await ctx.installerService.executeInstall({
      db:{driver:'sqlite',prefix:'bh_'},
      site:{siteName:'Test schedule',siteUrl:'http://localhost',timezone:'UTC',language:'en'},
      admin:{fullName:'Test Owner',email,password,confirmPassword:password}
    });
    const release = '1.0.0-b20261122222222.abcdef12';
    const dest = path.join(ctx.paths.releasesRoot, release);
    fs.cpSync('dist', path.join(dest, 'dist'), {recursive:true});
    ctx.releaseManager.upsertRegistryEntry({
      releaseId:release,version:'1.0.0',productionCommitSha:'a'.repeat(40),sourceCommitSha:null,
      buildTimestamp:null,downloadedAt:new Date().toISOString(),validationStatus:'valid',status:'staged'
    });
    const session = await ctx.sessions.create({adminId:1,ipAddress:'127.0.0.1',userAgent:'test'});
    const headers = {cookie:'bh_cms_session=' + session.rawToken,accept:'application/json'};
    const request = (action:string, at='', id=release, pass=password) => instance.app.inject({
      method:'POST',url:'/updates/git/activate',headers,
      payload:{action,at,release_id:id,confirm_activate:'yes',confirm_password:pass,_csrf:session.csrfToken}
    });
    const later = new Date(Date.now()+3600000).toISOString();
    assert.notEqual((await request('now','','bad')).statusCode,202);
    assert.notEqual((await request('now','',release,'wrong')).statusCode,202);
    assert.notEqual((await request('schedule','2000-01-01T00:00:00Z')).statusCode,202);
    const scheduled = await request('schedule',later);
    assert.equal(scheduled.statusCode,202,scheduled.body);
    assert.equal((await request('cancel','',scheduled.json().plan.id)).statusCode,202);
    assert.equal((await request('schedule',later)).statusCode,202);
    assert.equal(ctx.maintenance.isActive(),false);
    await instance.app.close();
    instance = await open();
    const page = await instance.app.inject({url:'/updates',headers});
    assert.equal(page.statusCode,200,page.body.slice(0,150));
    assert.match(page.body,/Update now or reschedule/);
    assert.equal((await request('now')).statusCode,202);
    for (let i=0;i<100 && !fs.existsSync(ctx.paths.restartMarkerFile);i++) {
      await new Promise(resolve => setTimeout(resolve,100));
    }
    assert.equal(ctx.releaseManager.getActiveVersion(),release);
    const maintenance = await instance.app.inject({url:'/'});
    assert.equal(maintenance.statusCode,503);
    assert.equal(maintenance.headers['retry-after'],'10');
    assert.match(maintenance.body,/Server maintenance/);
    await instance.app.close();
    instance = await createCmsApp({appRoot:root,releaseDir:dest,consoleLogging:false});
    await instance.app.ready();
    assert.equal(instance.ctx.maintenance.isActive(),false);
    const state = JSON.parse(fs.readFileSync(path.join(ctx.paths.updateStateDir,'activation.json'),'utf8'));
    assert.equal(state.status,'completed');
  } finally {
    await instance.app.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
});
