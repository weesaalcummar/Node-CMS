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
    const rootPkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
    assert.ok(staged1.releaseId.startsWith(`${rootPkg.version}-b`));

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
    assert.match(maintRes.body, /We're making BasketHunt better\.|Scheduled Update in Progress/);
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
    const curVer = ctx.configStore.getCurrentVersion();
    const release = `${curVer}-b20261122222222.abcdef12`;
    const dest = path.join(ctx.paths.releasesRoot, release);
    fs.cpSync('dist', path.join(dest, 'dist'), {recursive:true});
    ctx.releaseManager.upsertRegistryEntry({
      releaseId:release,version:curVer,productionCommitSha:'a'.repeat(40),sourceCommitSha:null,
      buildTimestamp:null,downloadedAt:new Date().toISOString(),validationStatus:'valid',status:'staged'
    });
    const session = await ctx.sessions.create({adminId:1,ipAddress:'127.0.0.1',userAgent:'test'});
    const headers = {cookie:'bh_cms_session=' + session.rawToken,accept:'application/json'};
    const request = (action:string, at='', id=release, pass=password) => instance.app.inject({
      method:'POST',url:'/super-admin/updates/git/activate',headers,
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
    const page = await instance.app.inject({url:'/super-admin/updates',headers});
    assert.equal(page.statusCode,200,page.body.slice(0,150));
    assert.match(page.body, /Install Update Now or Reschedule/);
    assert.equal((await request('now')).statusCode,202);
    for (let i=0;i<100 && !fs.existsSync(ctx.paths.restartMarkerFile);i++) {
      await new Promise(resolve => setTimeout(resolve,100));
    }
    assert.equal(ctx.releaseManager.getActiveVersion(),release);
    const maintenance = await instance.app.inject({url:'/'});
    assert.equal(maintenance.statusCode,503);
    assert.equal(maintenance.headers['retry-after'],'10');
    assert.match(maintenance.body,/We're making BasketHunt better\./);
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

test('GitReleaseService surfaces sanitized downloadError, cleans partial staging dirs, and supports v1.0.0 -> v1.2.0 upgrade & rollback', async () => {
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  const appRoot = createTempDir('bh-upgrade-v110-');
  const remoteBareDir = createTempDir('bh-upgrade-bare-');
  const workDir = createTempDir('bh-upgrade-work-');
  const prevRemote = process.env.BH_GIT_REMOTE_URL;
  copyTemplateDirs(appRoot);

  try {
    execFileSync('git', ['init', '--bare', remoteBareDir]);
    execFileSync('git', ['clone', remoteBareDir, workDir]);
    execFileSync('git', ['config', 'user.email', 'ci@baskethunt.test'], { cwd: workDir });
    execFileSync('git', ['config', 'user.name', 'BasketHunt CI'], { cwd: workDir });

    const writeBuild = (version: string, withMissingRuntimeFile = false) => {
      fs.writeFileSync(path.join(workDir, 'release-metadata.json'), JSON.stringify({
        version, minCompatibleVersion: '1.0.0', cumulativeUpgradeSupported: true,
      }));
      fs.writeFileSync(
        path.join(workDir, 'package.json'),
        JSON.stringify({ name: 'baskethunt-cms', version, engines: { node: '>=20.0.0' } }, null, 2)
      );
      fs.writeFileSync(path.join(workDir, 'package-lock.json'), JSON.stringify({ name: 'baskethunt-cms', version, lockfileVersion: 3 }));
      fs.writeFileSync(path.join(workDir, 'app.cjs'), 'module.exports = { startupPreflight: () => ({ ok: true }) };\n');
      fs.mkdirSync(path.join(workDir, 'bootstrap'), { recursive: true });
      fs.writeFileSync(path.join(workDir, 'bootstrap/supervisor.mjs'), 'export const ok = true;\n');
      fs.writeFileSync(path.join(workDir, 'ecosystem.config.cjs'), 'module.exports = { apps: [] };\n');
      fs.mkdirSync(path.join(workDir, 'dist/src'), { recursive: true });
      fs.mkdirSync(path.join(workDir, 'dist/migrations'), { recursive: true });
      if (withMissingRuntimeFile) {
        fs.rmSync(path.join(workDir, 'dist/src/server.js'), { force: true });
      } else {
        fs.writeFileSync(path.join(workDir, 'dist/src/server.js'), `exports.version = '${version}';\n`);
      }
      fs.writeFileSync(path.join(workDir, 'dist/migrations/0001_initial_schema.js'), 'exports.migration = {};\n');
      fs.writeFileSync(
        path.join(workDir, 'BUILD-INFO.json'),
        JSON.stringify({ product: 'baskethunt-cms', version, commitSha: 'abcdef1234567890abcdef1234567890abcdef12', buildTimestampUtc: new Date().toISOString() })
      );
      execFileSync('git', ['add', '-A'], { cwd: workDir });
      execFileSync('git', ['commit', '-m', `chore(production): publish v${version}`], { cwd: workDir });
    };

    // Baseline v1.0.0
    writeBuild('1.0.0');
    execFileSync('git', ['branch', '-M', 'production'], { cwd: workDir });
    execFileSync('git', ['push', '-u', 'origin', 'production'], { cwd: workDir });
    const v100Sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workDir, encoding: 'utf8' }).trim();

    // Broken v1.2.0 build missing dist/src/server.js -> must fail cleanly with sanitized downloadError
    writeBuild('1.2.0', true);
    execFileSync('git', ['push', 'origin', 'production'], { cwd: workDir });

    process.env.BH_GIT_REMOTE_URL = remoteBareDir;
    const { app, ctx } = await createCmsApp({ appRoot, consoleLogging: false });
    await ctx.installerService.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: { siteName: 'Upgrade Test CMS', siteUrl: 'https://upgrade.test', timezone: 'UTC', language: 'en' },
      admin: { fullName: 'Owner', email: 'owner@upgrade.test', password: 'Test-Only-12345!', confirmPassword: 'Test-Only-12345!' },
    });

    // Seed v1.0.0 as active release
    const v100Dir = path.join(ctx.paths.releasesRoot, `1.0.0-b20261226000000.${v100Sha.slice(0, 8)}`);
    fs.mkdirSync(path.join(v100Dir, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(v100Dir, 'BUILD-INFO.json'),
      JSON.stringify({ version: '1.0.0', commitSha: v100Sha })
    );
    ctx.releaseManager.switchReleaseAtomic(path.basename(v100Dir), 'owner@upgrade.test', 'Initial v1.0.0');

    await assert.rejects(() => ctx.gitReleaseService.downloadAndStageUpdate({ skipNpmInstall: true, actor: 'owner@upgrade.test' }));
    const failedState = ctx.gitReleaseService.getState();
    assert.equal(failedState.downloadStage, 'failed');
    assert.ok(failedState.downloadError && failedState.downloadError.includes('validating metadata failed'));
    assert.equal(fs.readdirSync(ctx.paths.releasesRoot).length, 1, 'Failed staging must not leave partial dirs');

    // Fix v1.2.0 build and stage + activate
    writeBuild('1.2.0', false);
    execFileSync('git', ['push', 'origin', 'production'], { cwd: workDir });
    const v110Sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workDir, encoding: 'utf8' }).trim();

    const checkRes = await ctx.gitReleaseService.checkForUpdates();
    assert.equal(checkRes.lastCheckStatus, 'update_available');
    assert.equal(checkRes.availableCommitSha, v110Sha);

    const staged = await ctx.gitReleaseService.downloadAndStageUpdate({ skipNpmInstall: true, actor: 'owner@upgrade.test' });
    assert.equal(staged.version, '1.2.0');
    const manifestPath = path.join(ctx.paths.releasesRoot, staged.releaseId, 'release-metadata.json');
    const savedManifest = fs.readFileSync(manifestPath, 'utf8');
    fs.unlinkSync(manifestPath);
    const recheck = () => ctx.gitReleaseService.validateReleaseCompatibilityOrThrow(staged.releaseId);
    assert.throws(recheck, /metadata/);
    for (const bad of ['{', '{}', JSON.stringify({ ...JSON.parse(savedManifest), version: '2.0.0' }),
      JSON.stringify({ ...JSON.parse(savedManifest), minCompatibleVersion: '1.1.0', cumulativeUpgradeSupported: false })]) {
      fs.writeFileSync(manifestPath, bad);
      assert.throws(recheck, /metadata|Sequential/);
    }
    fs.writeFileSync(manifestPath, savedManifest);
    assert.doesNotThrow(recheck);
    assert.equal(ctx.gitReleaseService.getState().downloadError, null);

    await ctx.gitReleaseService.activateRelease({ releaseId: staged.releaseId, actor: 'owner@upgrade.test', skipRestart: true });
    assert.equal(ctx.releaseManager.getActiveVersion(), staged.releaseId);
    assert.equal(ctx.gitReleaseService.getState().availableCommitSha, null);

    // Check-for-updates must now report up_to_date (installed update excluded)
    const afterCheck = await ctx.gitReleaseService.checkForUpdates();
    assert.equal(afterCheck.lastCheckStatus, 'up_to_date');

    // Rollback to v1.0.0 and reinstall v1.2.0
    await ctx.gitReleaseService.rollbackRelease({ targetReleaseId: path.basename(v100Dir), actor: 'owner@upgrade.test', skipRestart: true });
    assert.equal(ctx.releaseManager.getActiveVersion(), path.basename(v100Dir));
    await ctx.gitReleaseService.activateRelease({ releaseId: staged.releaseId, actor: 'owner@upgrade.test', skipRestart: true });
    assert.equal(ctx.releaseManager.getActiveVersion(), staged.releaseId);

    await app.close();
  } finally {
    if (prevRemote === undefined) delete process.env.BH_GIT_REMOTE_URL;
    else process.env.BH_GIT_REMOTE_URL = prevRemote;
    fs.rmSync(appRoot, { recursive: true, force: true });
    fs.rmSync(remoteBareDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
