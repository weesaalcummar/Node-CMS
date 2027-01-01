import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MigrationEngine } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import { SecretsVaultService, resolveVaultKeyInfo } from '../src/enterprise/crypto-vault.js';
import { verifyManifestSignature, parseAndValidateEd25519PublicKey } from '../src/updater/crypto.js';

const SIGN_TOOL = path.resolve(process.cwd(), 'tools', 'sign-production-release.mjs');

test('AUD-01: sign-production-release.mjs refuses repo-internal keygen, signs, verifies, and detects tampering', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p66a-sign-'));
  const keyDir = path.join(tmpRoot, 'keys');
  const treeDir = path.join(tmpRoot, 'tree');
  try {
    // 1. Refuse generating private key inside git repo
    assert.throws(() => {
      execFileSync(process.execPath, [SIGN_TOOL, 'keygen', '--out-dir', path.join(process.cwd(), 'tmp-bad-key')], { stdio: 'pipe' });
    });

    // 2. Generate temporary isolated keypair outside repo
    const kg = JSON.parse(execFileSync(process.execPath, [SIGN_TOOL, 'keygen', '--out-dir', keyDir], { encoding: 'utf8' }));
    assert.equal(kg.ok, true);
    const privPath = path.join(keyDir, 'release-signing.priv.pem');
    const pubPath = path.join(keyDir, 'release-signing.pub.pem');
    assert.equal(fs.statSync(privPath).mode & 0o777, 0o600);

    // 3. Build minimal tree with BUILD-INFO.json and runtime file
    fs.mkdirSync(path.join(treeDir, 'log'), { recursive: true });
    fs.writeFileSync(path.join(treeDir, 'BUILD-INFO.json'), JSON.stringify({ version: '1.1.9', commitSha: 'a'.repeat(40) }) + '\n');
    fs.writeFileSync(path.join(treeDir, 'VERSION'), '1.1.9\n');
    fs.writeFileSync(path.join(treeDir, 'log', 'stderr.log'), '');

    // 4. Sign & verify
    const signed = JSON.parse(execFileSync(process.execPath, [SIGN_TOOL, 'sign', '--tree', treeDir, '--key', privPath], { encoding: 'utf8' }));
    assert.equal(signed.ok, true);
    assert.equal(signed.symlinks, 0);
    const verified = JSON.parse(execFileSync(process.execPath, [SIGN_TOOL, 'verify', '--tree', treeDir, '--pub', pubPath], { encoding: 'utf8' }));
    assert.equal(verified.ok, true);
    assert.equal(verified.signaturesValid, true);

    // 5. Verify compatibility with installed CMS verifyManifestSignature()
    const pubPem = fs.readFileSync(pubPath, 'utf8');
    const parsed = parseAndValidateEd25519PublicKey(pubPem);
    const res = verifyManifestSignature(
      fs.readFileSync(path.join(treeDir, 'BUILD-INFO.json')),
      fs.readFileSync(path.join(treeDir, 'RELEASE-SIGNATURE.sig'), 'utf8'),
      [{ pem: parsed.canonicalPem, source: 'production-file', keyId: parsed.keyId }]
    );
    assert.equal(res.valid, true);

    // 6. Wrong key rejected by verifyManifestSignature()
    const wrong = crypto.generateKeyPairSync('ed25519');
    const wp = parseAndValidateEd25519PublicKey(wrong.publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const badRes = verifyManifestSignature(
      fs.readFileSync(path.join(treeDir, 'BUILD-INFO.json')),
      fs.readFileSync(path.join(treeDir, 'RELEASE-SIGNATURE.sig'), 'utf8'),
      [{ pem: wp.canonicalPem, source: 'production-file', keyId: wp.keyId }]
    );
    assert.equal(badRes.valid, false);

    // 7. Tampered file fails verify
    fs.writeFileSync(path.join(treeDir, 'VERSION'), '9.9.9\n');
    assert.throws(() => {
      execFileSync(process.execPath, [SIGN_TOOL, 'verify', '--tree', treeDir, '--pub', pubPath], { stdio: 'pipe' });
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-03: dedicated vault.key migration preserves secrets across sessionSecret rotation & rejects malformed key', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p66a-vault-'));
  const cfgDir = path.join(tmpDir, 'config');
  const dbPath = path.join(tmpDir, 'vault.sqlite');
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
  const prevEnv = process.env.BH_VAULT_KEY;
  delete process.env.BH_VAULT_KEY;

  try {
    await new MigrationEngine(db, path.join(tmpDir, 'state')).runUp(ALL_CMS_MIGRATIONS);

    let sessionSecret = 'legacy-session-secret-0123456789abcdef';
    const vault = new SecretsVaultService(() => db, () => sessionSecret, cfgDir);
    assert.equal(vault.getKeySource(), 'session_secret');

    // Store two legacy secrets encrypted with sessionSecret
    const id1 = await vault.store({ name: 'smtp.pass', value: 'SecretSmtp!1', actorEmail: 'admin@test' });
    const id2 = await vault.store({ name: 'oidc.secret', value: 'SecretOidc!2', actorEmail: 'admin@test' });

    // Migrate to dedicated private vault.key
    const mig = await vault.migrateToDedicatedVaultKey(cfgDir);
    assert.equal(mig.alreadyDedicated, false);
    assert.equal(mig.migratedCount, 2);
    assert.equal(fs.statSync(mig.keyPath).mode & 0o777, 0o600);
    assert.equal(vault.getKeySource(), 'file');

    // Rotate sessionSecret completely -> vault decryption MUST continue succeeding!
    sessionSecret = 'rotated-brand-new-session-secret-xyz987654';
    assert.equal(await vault.getPlaintextForService(id1), 'SecretSmtp!1');
    assert.equal(await vault.getPlaintextForService(id2), 'SecretOidc!2');

    // Idempotent second call never overwrites existing key
    const mig2 = await vault.migrateToDedicatedVaultKey(cfgDir);
    assert.equal(mig2.alreadyDedicated, true);

    // BH_VAULT_KEY overrides file
    process.env.BH_VAULT_KEY = 'override-env-vault-key-0123456789';
    assert.equal(resolveVaultKeyInfo(cfgDir, () => sessionSecret).source, 'env');
    delete process.env.BH_VAULT_KEY;

    // Malformed vault.key fails safely instead of regenerating
    fs.writeFileSync(mig.keyPath, 'short', { mode: 0o600 });
    assert.throws(() => resolveVaultKeyInfo(cfgDir, () => sessionSecret), /malformed/i);
  } finally {
    if (prevEnv === undefined) delete process.env.BH_VAULT_KEY;
    else process.env.BH_VAULT_KEY = prevEnv;
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-03 (Lifecycle): createCmsApp() automatically provisions vault.key and migrates legacy sessionSecret rows on startup', async () => {
  const { createCmsApp } = await import('../src/core/app-factory.js');
  const { ConfigStore } = await import('../src/config/config-store.js');
  const { createAppPaths } = await import('../src/core/paths.js');
  const { PRODUCT_ID } = await import('../src/core/constants.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p66a-lifecycle-'));
  const prevEnv = process.env.BH_VAULT_KEY;
  delete process.env.BH_VAULT_KEY;

  try {
    const paths = createAppPaths({ appRoot: tmpDir, releaseDir: process.cwd() });
    const dbPath = path.join(paths.sharedRoot, 'data', 'lc.sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(paths.configDir, { recursive: true });

    const initialSecret = crypto.randomBytes(32).toString('hex');
    const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
    await new MigrationEngine(db, paths.updateStateDir).runUp(ALL_CMS_MIGRATIONS);

    // Seed legacy record encrypted with sessionSecret (NO vault.key exists yet)
    const legacyVault = new SecretsVaultService(() => db, () => initialSecret, paths.configDir);
    assert.equal(legacyVault.getKeySource(), 'session_secret');
    const legacySecretId = await legacyVault.store({
      name: 'oidc.client_secret',
      value: 'LegacyOidcSecret!2026',
      actorEmail: 'owner@baskethunt.local',
    });
    await db.close();

    const cfgStore = new ConfigStore(paths);
    cfgStore.save({
      product: PRODUCT_ID,
      installed: true,
      installedAt: new Date().toISOString(),
      installationId: 'p66a-lc',
      version: '1.1.9',
      siteName: 'Lifecycle Test CMS',
      siteUrl: 'http://127.0.0.1:0',
      adminPath: '/super-admin',
      timezone: 'UTC',
      language: 'en',
      backupRetentionCount: 3,
      logLevel: 'error',
      sessionSecret: initialSecret,
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath },
    });

    // Boot real CMS app -> MUST automatically create vault.key (0600) and migrate legacySecretId!
    const { app, ctx } = await createCmsApp({ appRoot: tmpDir, releaseDir: process.cwd(), skipAutoReload: true });
    const vaultKeyPath = path.join(paths.configDir, 'vault.key');
    assert.equal(fs.existsSync(vaultKeyPath), true, 'vault.key must be automatically provisioned during createCmsApp()');
    assert.equal(fs.statSync(vaultKeyPath).mode & 0o777, 0o600, 'vault.key must have 0600 permissions');
    assert.equal(ctx.vault.getKeySource(), 'file');
    assert.equal(await ctx.vault.getPlaintextForService(legacySecretId), 'LegacyOidcSecret!2026');
    const savedKeyContents = fs.readFileSync(vaultKeyPath, 'utf8');
    await app.close();

    // Rotate sessionSecret and restart -> vault.key MUST persist unchanged and secret MUST stay decryptable!
    cfgStore.update({ sessionSecret: crypto.randomBytes(32).toString('hex') });
    const { app: app2, ctx: ctx2 } = await createCmsApp({ appRoot: tmpDir, releaseDir: process.cwd(), skipAutoReload: true });
    assert.equal(fs.readFileSync(vaultKeyPath, 'utf8'), savedKeyContents, 'vault.key must persist across restart');
    assert.equal(await ctx2.vault.getPlaintextForService(legacySecretId), 'LegacyOidcSecret!2026');
    await app2.close();
  } finally {
    if (prevEnv === undefined) delete process.env.BH_VAULT_KEY;
    else process.env.BH_VAULT_KEY = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-01 (Runtime): GitReleaseService verifies RELEASE-CHECKSUMS.sig & rejects tampered/unexpected files', async () => {
  const { createCmsApp } = await import('../src/core/app-factory.js');
  const { ConfigStore } = await import('../src/config/config-store.js');
  const { createAppPaths } = await import('../src/core/paths.js');
  const { CMS_VERSION, PRODUCT_ID } = await import('../src/core/constants.js');
  const [maj = 1, min = 1, pat = 0] = CMS_VERSION.split('.').map(Number);
  const nextVer = `${maj}.${min}.${pat + 1}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p66a-grs-'));
  const bareRepo = path.join(tmpDir, 'remote.git');
  const workRepo = path.join(tmpDir, 'work');
  const keyDir = path.join(tmpDir, 'keys');
  const prevReq = process.env.BH_REQUIRE_GIT_SIGNATURES;
  const prevRemote = process.env.BH_GIT_REMOTE_URL;

  try {
    const kg = JSON.parse(execFileSync(process.execPath, [SIGN_TOOL, 'keygen', '--out-dir', keyDir], { encoding: 'utf8' }));
    const privPath = path.join(keyDir, 'release-signing.priv.pem');
    const pubPem = fs.readFileSync(path.join(keyDir, 'release-signing.pub.pem'), 'utf8');

    // Prepare isolated bare Git remote with a signed candidate release
    execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareRepo, workRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepo, 'config', 'user.email', 'test@baskethunt.local']);
    execFileSync('git', ['-C', workRepo, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', workRepo, 'checkout', '-b', 'production'], { stdio: 'ignore' });
    fs.mkdirSync(path.join(workRepo, 'dist', 'src'), { recursive: true });
    fs.mkdirSync(path.join(workRepo, 'dist', 'migrations'), { recursive: true });
    fs.mkdirSync(path.join(workRepo, 'bootstrap'), { recursive: true });
    fs.mkdirSync(path.join(workRepo, 'log'), { recursive: true });
    fs.writeFileSync(path.join(workRepo, 'app.cjs'), '// stub\n');
    fs.writeFileSync(path.join(workRepo, 'ecosystem.config.cjs'), '// stub\n');
    fs.writeFileSync(path.join(workRepo, 'bootstrap', 'supervisor.mjs'), '// stub\n');
    fs.writeFileSync(path.join(workRepo, 'package.json'), JSON.stringify({ name: 'baskethunt-cms', version: nextVer }));
    fs.writeFileSync(path.join(workRepo, 'package-lock.json'), JSON.stringify({ name: 'baskethunt-cms', version: nextVer, lockfileVersion: 3, packages: { '': { name: 'baskethunt-cms', version: nextVer } } }));
    fs.writeFileSync(path.join(workRepo, 'release-metadata.json'), JSON.stringify({ version: nextVer, minCompatibleVersion: '1.1.4', cumulativeUpgradeSupported: true, restartRequired: true, migrationRequired: false }));
    fs.writeFileSync(path.join(workRepo, 'VERSION'), `${nextVer}\n`);
    fs.writeFileSync(path.join(workRepo, 'BUILD-INFO.json'), JSON.stringify({ product: 'baskethunt-cms', version: nextVer, commitSha: 'b'.repeat(40), buildTimestampUtc: new Date().toISOString() }) + '\n');
    fs.writeFileSync(path.join(workRepo, 'dist', 'src', 'server.js'), 'export async function startServer() {}\n');
    fs.writeFileSync(path.join(workRepo, 'dist', 'migrations', '0001_initial_schema.js'), 'export const migration = { id: "0001_initial_schema" };\n');
    fs.writeFileSync(path.join(workRepo, 'log', 'stderr.log'), '');
    execFileSync(process.execPath, [SIGN_TOOL, 'sign', '--tree', workRepo, '--key', privPath], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepo, 'add', '-A']);
    execFileSync('git', ['-C', workRepo, 'commit', '-m', `chore(production): publish v${nextVer} from ${'b'.repeat(40)}`], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepo, 'push', 'origin', 'production'], { stdio: 'ignore' });
    const goodSha = execFileSync('git', ['-C', workRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // Boot isolated CMS trusting the temporary public key
    const paths = createAppPaths({ appRoot: path.join(tmpDir, 'cms'), releaseDir: process.cwd() });
    const dbPath = path.join(paths.sharedRoot, 'data', 'grs.sqlite');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(paths.configDir, { recursive: true });
    const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath });
    await new MigrationEngine(db, paths.updateStateDir).runUp(ALL_CMS_MIGRATIONS);
    await db.close();

    new ConfigStore(paths).save({
      product: PRODUCT_ID,
      installed: true,
      installedAt: new Date().toISOString(),
      installationId: 'p66a-grs',
      version: CMS_VERSION,
      siteName: 'GRS Sig Test',
      siteUrl: 'http://127.0.0.1:0',
      adminPath: '/super-admin',
      timezone: 'UTC',
      language: 'en',
      backupRetentionCount: 3,
      logLevel: 'error',
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      database: { driver: 'sqlite', prefix: 'bh_', sqlitePath: dbPath },
    });

    process.env.BH_REQUIRE_GIT_SIGNATURES = 'true';
    process.env.BH_GIT_REMOTE_URL = bareRepo;
    const { app, ctx } = await createCmsApp({ appRoot: path.join(tmpDir, 'cms'), releaseDir: process.cwd(), skipAutoReload: true });
    await ctx.updateTrustStore.addKey({ name: 'Temp Prod Key', rawKey: pubPem, configuredBy: 'owner@test', source: 'dashboard' });
    assert.ok(kg.keyId);

    // 1. Valid signed release with intact RELEASE-CHECKSUMS.sig -> ACCEPTED
    const staged = await ctx.gitReleaseService.downloadAndStageUpdate({ targetSha: goodSha, skipNpmInstall: true, actor: 'owner@test' });
    assert.equal(staged.signatureVerified, true);
    assert.equal(staged.version, nextVer);

    // 2. Add unexpected unsigned executable file WITHOUT re-signing -> REJECTED!
    fs.writeFileSync(path.join(workRepo, 'evil.js'), 'console.log("tampered");\n');
    execFileSync('git', ['-C', workRepo, 'add', 'evil.js']);
    execFileSync('git', ['-C', workRepo, 'commit', '-m', `chore(production): publish v${nextVer} from ${'c'.repeat(40)}`], { stdio: 'ignore' });
    execFileSync('git', ['-C', workRepo, 'push', 'origin', 'production'], { stdio: 'ignore' });
    const badSha = execFileSync('git', ['-C', workRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await assert.rejects(() => ctx.gitReleaseService.downloadAndStageUpdate({ targetSha: badSha, skipNpmInstall: true, actor: 'owner@test' }), /Unexpected unsigned file/i);

    await app.close();
  } finally {
    if (prevReq === undefined) delete process.env.BH_REQUIRE_GIT_SIGNATURES;
    else process.env.BH_REQUIRE_GIT_SIGNATURES = prevReq;
    if (prevRemote === undefined) delete process.env.BH_GIT_REMOTE_URL;
    else process.env.BH_GIT_REMOTE_URL = prevRemote;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
