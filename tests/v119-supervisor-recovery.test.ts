import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

async function waitForJson(url: string, timeoutMs = 15000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function getFreePort(): number {
  return 34000 + Math.floor(Math.random() * 10000);
}

function linkOrCopyDir(src: string, dest: string) {
  if (fs.existsSync(src) && !fs.existsSync(dest)) {
    fs.symlinkSync(src, dest, 'dir');
  }
}

function createFakeCompiledRelease(relDir: string, version: string, opts?: { throwOnStart?: boolean; legacySupervisor?: boolean }) {
  fs.mkdirSync(path.join(relDir, 'dist', 'src'), { recursive: true });
  fs.mkdirSync(path.join(relDir, 'dist', 'migrations'), { recursive: true });
  fs.mkdirSync(path.join(relDir, 'dist', 'views', 'errors'), { recursive: true });
  fs.mkdirSync(path.join(relDir, 'bootstrap'), { recursive: true });
  fs.writeFileSync(path.join(relDir, 'dist', 'migrations', '0001_initial_schema.js'), '');
  fs.writeFileSync(path.join(relDir, 'package.json'), JSON.stringify({ name: 'baskethunt-cms', version, type: 'module' }));
  fs.copyFileSync(
    path.join(REPO_ROOT, 'views', 'errors', 'maintenance.njk'),
    path.join(relDir, 'dist', 'views', 'errors', 'maintenance.njk')
  );
  if (opts?.legacySupervisor) {
    // Simulates pre-v1.1.19 supervisor that does NOT export runSupervisor and fails if imported
    fs.writeFileSync(
      path.join(relDir, 'bootstrap', 'supervisor.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(path.join(relDir, 'LEGACY_SUPERVISOR_RAN'))}, 'bad'); throw new Error('Legacy supervisor should never be imported');\n`
    );
  }
  const serverCode = opts?.throwOnStart
    ? `export async function startServer() { throw new Error('Simulated crash in ${version}'); }\n`
    : `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
export async function startServer(opts = {}) {
  const bootInstanceId = String(Date.now()) + '-' + Math.random().toString(16).slice(2, 8);
  const sharedRoot = opts.sharedRoot || process.env.BH_SHARED_ROOT;
  const releaseDir = opts.releaseDir || process.env.BH_RELEASE_DIR;
  const pointerFile = opts.pointerFile || process.env.BH_POINTER_FILE;
  const maintFile = path.join(sharedRoot, 'update-state', 'maintenance.json');
  const pendingFile = path.join(sharedRoot, 'update-state', 'pending-maintenance-clear.json');
  // Simulate activation-queue.ts onReady clearing updater-owned maintenance on matching healthy boot
  if (fs.existsSync(pendingFile)) {
    try {
      const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
      const ptr = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
      const activeVer = ptr.activeVersion || ptr.releaseId || ptr.version;
      if (activeVer === '${version}' && pending.targetId === '${version}') {
        if (fs.existsSync(maintFile)) {
          const m = JSON.parse(fs.readFileSync(maintFile, 'utf8'));
          if (m.jobId === pending.jobId) fs.unlinkSync(maintFile);
        }
        fs.unlinkSync(pendingFile);
      }
    } catch {}
  }
  const server = http.createServer((req, res) => {
    if (req.url === '/livez') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        status: 'alive',
        version: '${version}',
        bootInstanceId,
        releaseDir,
        pointerFile,
        maintenanceActive: fs.existsSync(maintFile),
      }));
      return;
    }
    res.writeHead(fs.existsSync(maintFile) ? 503 : 200, { 'content-type': 'text/plain' });
    res.end(fs.existsSync(maintFile) ? 'maintenance' : 'ok-${version}');
  });
  return { app: { server }, close: async () => new Promise((r) => server.close(() => r())) };
}
`;
  fs.writeFileSync(path.join(relDir, 'dist', 'src', 'server.js'), serverCode);
}

describe('v1.1.19 supervisor lifecycle, unified pointer & recovery', () => {
  it('supervisor.mjs exports runSupervisor and reconciles pointer formats safely', async () => {
    process.env.BH_SUPERVISOR_NO_AUTOSTART = 'true';
    const supUrl = pathToFileURL(path.join(REPO_ROOT, 'bootstrap', 'supervisor.mjs')).href;
    const sup = await import(supUrl);
    assert.equal(typeof sup.runSupervisor, 'function');
    assert.equal(typeof sup.resolveAuthoritativePointerFile, 'function');
    assert.equal(typeof sup.normalizePointerObject, 'function');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-ptr-test-'));
    try {
      const shared = path.join(tmp, 'private');
      const releases = path.join(tmp, 'releases');
      fs.mkdirSync(path.join(shared, 'update-state'), { recursive: true });
      fs.mkdirSync(releases, { recursive: true });

      // Respects explicit BH_POINTER_FILE
      const customPtr = path.join(shared, 'update-state', 'active-release.json');
      assert.equal(sup.resolveAuthoritativePointerFile(tmp, shared, customPtr), customPtr);

      // Uses standalone active-release.json when current-release.json is absent
      fs.writeFileSync(customPtr, JSON.stringify({ releaseId: '1.1.18', activatedAt: '2027-01-01T00:00:00Z' }));
      assert.equal(sup.resolveAuthoritativePointerFile(tmp, shared), customPtr);

      // Reconciles conflicting pointers by activatedAt timestamp
      const stdPtr = path.join(tmp, 'current-release.json');
      fs.writeFileSync(stdPtr, JSON.stringify({ activeVersion: '1.1.19', activatedAt: '2027-01-02T00:00:00Z' }));
      assert.equal(sup.resolveAuthoritativePointerFile(tmp, shared), stdPtr);

      // Normalizes legacy pointer formats & rejects traversal
      assert.equal(sup.normalizePointerObject({ activeVersion: '1.1.19' }, releases)?.activeVersion, '1.1.19');
      assert.equal(sup.normalizePointerObject({ releaseId: '1.1.18' }, releases)?.activeVersion, '1.1.18');
      assert.equal(sup.normalizePointerObject({ version: '1.1.14' }, releases)?.activeVersion, '1.1.14');
      assert.equal(sup.normalizePointerObject({ releaseDir: path.join(releases, '1.1.17') }, releases)?.activeVersion, '1.1.17');
      assert.equal(sup.normalizePointerObject({ activeVersion: '../../etc' }, releases), null);
      assert.equal(sup.normalizePointerObject({ releaseDir: '/etc/passwd' }, releases), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('TEST C: standard app.cjs respects current-release.json, reloads on restart.request & clears maintenance', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-c-'));
    const port = getFreePort();
    let child: ChildProcess | null = null;
    try {
      fs.mkdirSync(path.join(tmp, 'bootstrap'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'private', 'update-state'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'dist', 'src'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'dist', 'migrations'), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'app.cjs'), path.join(tmp, 'app.cjs'));
      fs.copyFileSync(path.join(REPO_ROOT, 'bootstrap', 'supervisor.mjs'), path.join(tmp, 'bootstrap', 'supervisor.mjs'));
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'baskethunt-cms', version: '1.1.18', type: 'module' }));
      fs.writeFileSync(path.join(tmp, 'dist', 'migrations', '0001_initial_schema.js'), '');
      linkOrCopyDir(path.join(REPO_ROOT, 'node_modules'), path.join(tmp, 'node_modules'));

      createFakeCompiledRelease(path.join(tmp, 'releases', '1.1.18'), '1.1.18');
      createFakeCompiledRelease(path.join(tmp, 'releases', '1.1.19'), '1.1.19');
      fs.writeFileSync(
        path.join(tmp, 'current-release.json'),
        JSON.stringify({ activeVersion: '1.1.18', previousVersion: null, activatedAt: new Date().toISOString() })
      );

      child = spawn(process.execPath, ['app.cjs'], {
        cwd: tmp,
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), BH_APP_CJS_NO_AUTOBOOT: 'false', BH_SUPERVISOR_NO_AUTOSTART: '' },
        stdio: 'pipe',
      });

      const first = await waitForJson(`http://127.0.0.1:${port}/livez`);
      assert.equal(first.version, '1.1.18');
      assert.equal(fs.realpathSync(String(first.pointerFile)), fs.realpathSync(path.join(tmp, 'current-release.json')));

      // Simulate activation: update pointer + updater-owned maintenance + pending-maintenance-clear + restart.request
      fs.writeFileSync(
        path.join(tmp, 'current-release.json'),
        JSON.stringify({ activeVersion: '1.1.19', previousVersion: '1.1.18', activatedAt: new Date().toISOString() })
      );
      fs.writeFileSync(
        path.join(tmp, 'private', 'update-state', 'maintenance.json'),
        JSON.stringify({ active: true, reason: 'update', jobId: 'job-c1', startedAt: new Date().toISOString() })
      );
      fs.writeFileSync(
        path.join(tmp, 'private', 'update-state', 'pending-maintenance-clear.json'),
        JSON.stringify({ jobId: 'job-c1', targetId: '1.1.19', action: 'activate' })
      );
      fs.writeFileSync(path.join(tmp, 'private', 'update-state', 'restart.request'), JSON.stringify({ reason: 'test-c' }));

      // Wait for supervisor reload to serve 1.1.19 with new bootInstanceId and cleared maintenance
      let second: Record<string, unknown> | null = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const res = await waitForJson(`http://127.0.0.1:${port}/livez`, 3000);
        if (res.version === '1.1.19') { second = res; break; }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(second, 'Expected reload to v1.1.19');
      assert.notEqual(second.bootInstanceId, first.bootInstanceId);
      assert.equal(second.maintenanceActive, false);
      assert.equal(fs.existsSync(path.join(tmp, 'private', 'update-state', 'restart.request')), false);
    } finally {
      if (child) await stopChild(child);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('TEST D: standalone recovery app.cjs skips buggy legacy nested supervisor, clears maintenance & handles reload', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-d-'));
    const port = getFreePort();
    let child: ChildProcess | null = null;
    try {
      fs.mkdirSync(path.join(tmp, 'private', 'update-state'), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'artifacts', 'bootstrap', 'app.cjs'), path.join(tmp, 'app.cjs'));
      createFakeCompiledRelease(path.join(tmp, 'releases', '1.1.18'), '1.1.18', { legacySupervisor: true });
      createFakeCompiledRelease(path.join(tmp, 'releases', '1.1.19'), '1.1.19');

      // Simulate stuck v1.1.18 standalone install with activeVersion pointer & updater-owned maintenance
      fs.writeFileSync(
        path.join(tmp, 'private', 'update-state', 'active-release.json'),
        JSON.stringify({ activeVersion: '1.1.18', previousVersion: '1.1.17', activatedAt: new Date().toISOString() })
      );
      fs.writeFileSync(
        path.join(tmp, 'private', 'update-state', 'maintenance.json'),
        JSON.stringify({ active: true, reason: 'update', jobId: 'job-d1', startedAt: new Date().toISOString() })
      );
      fs.writeFileSync(
        path.join(tmp, 'private', 'update-state', 'pending-maintenance-clear.json'),
        JSON.stringify({ jobId: 'job-d1', targetId: '1.1.18', action: 'activate' })
      );

      child = spawn(process.execPath, ['app.cjs'], {
        cwd: tmp,
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
        stdio: 'pipe',
      });

      const first = await waitForJson(`http://127.0.0.1:${port}/livez`);
      assert.equal(first.version, '1.1.18');
      assert.equal(first.maintenanceActive, false);
      assert.equal(fs.realpathSync(String(first.pointerFile)), fs.realpathSync(path.join(tmp, 'private', 'update-state', 'active-release.json')));
      assert.equal(fs.existsSync(path.join(tmp, 'releases', '1.1.18', 'LEGACY_SUPERVISOR_RAN')), false);

      // Now upgrade from recovered 1.1.18 -> 1.1.19 via restart.request
      fs.writeFileSync(
        path.join(tmp, 'private', 'update-state', 'active-release.json'),
        JSON.stringify({ activeVersion: '1.1.19', previousVersion: '1.1.18', activatedAt: new Date().toISOString() })
      );
      fs.writeFileSync(path.join(tmp, 'private', 'update-state', 'restart.request'), JSON.stringify({ reason: 'test-d-upgrade' }));

      let second: Record<string, unknown> | null = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const res = await waitForJson(`http://127.0.0.1:${port}/livez`, 3000);
        if (res.version === '1.1.19') { second = res; break; }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(second, 'Expected standalone recovery supervisor to reload to v1.1.19');
      assert.notEqual(second.bootInstanceId, first.bootInstanceId);
    } finally {
      if (child) await stopChild(child);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('TEST E: failed target release startup rolls back automatically to previous verified release', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-test-e-'));
    const port = getFreePort();
    let child: ChildProcess | null = null;
    try {
      fs.mkdirSync(path.join(tmp, 'private', 'update-state'), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'artifacts', 'bootstrap', 'app.cjs'), path.join(tmp, 'app.cjs'));
      createFakeCompiledRelease(path.join(tmp, 'releases', '1.1.19'), '1.1.19');
      createFakeCompiledRelease(path.join(tmp, 'releases', '1.1.99'), '1.1.99', { throwOnStart: true });

      const pointerFile = path.join(tmp, 'private', 'update-state', 'active-release.json');
      fs.writeFileSync(
        pointerFile,
        JSON.stringify({ activeVersion: '1.1.99', previousVersion: '1.1.19', activatedAt: new Date().toISOString() })
      );
      fs.writeFileSync(
        path.join(tmp, 'private', 'update-state', 'maintenance.json'),
        JSON.stringify({ active: true, reason: 'update', jobId: 'job-e1', startedAt: new Date().toISOString() })
      );
      fs.writeFileSync(
        path.join(tmp, 'private', 'update-state', 'pending-maintenance-clear.json'),
        JSON.stringify({ jobId: 'job-e1', targetId: '1.1.99', action: 'activate' })
      );

      child = spawn(process.execPath, ['app.cjs'], {
        cwd: tmp,
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port) },
        stdio: 'pipe',
      });

      const live = await waitForJson(`http://127.0.0.1:${port}/livez`);
      assert.equal(live.version, '1.1.19');
      assert.equal(live.maintenanceActive, false);
      const ptrAfter = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
      assert.equal(ptrAfter.activeVersion, '1.1.19');
      assert.equal(ptrAfter.previousVersion, '1.1.99');
      assert.match(String(ptrAfter.rollbackReason || ''), /Startup failure in 1\.1\.99/);
    } finally {
      if (child) await stopChild(child);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
