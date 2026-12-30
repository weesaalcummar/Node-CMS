import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCmsApp } from '../src/core/app-factory.js';

test('Phase 5.2 Distribution & Log Preservation: empty log/stderr.log, zero dev leaks, preserved logs & HTTP log denial', async () => {
  const tmpTree = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-p52-tree-'));
  try {
    // Build isolated production tree
    execFileSync('node', ['tools/prepare-production-tree.mjs', '--out', tmpTree], {
      cwd: process.cwd(),
      stdio: 'pipe',
    });

    // TEST 01 & 04: log/stderr.log exists before startup and is exactly 0 bytes
    const stderrPath = path.join(tmpTree, 'log', 'stderr.log');
    assert.equal(fs.existsSync(stderrPath), true, 'Expected log/stderr.log to exist in fresh production tree');
    assert.equal(fs.statSync(stderrPath).size, 0, 'Expected packaged log/stderr.log to be exactly 0 bytes');

    // TEST 05 & 18: no dev/customer files leak into fresh production tree
    for (const forbidden of ['src', 'tests', 'tools', 'private', 'shared', 'artifacts', 'docs', '.env']) {
      assert.equal(fs.existsSync(path.join(tmpTree, forbidden)), false, `Forbidden path leaked: ${forbidden}`);
    }

    // TEST 17: production package.json has zero devDependencies
    const prodPkg = JSON.parse(fs.readFileSync(path.join(tmpTree, 'package.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(prodPkg.devDependencies, undefined, 'Expected zero devDependencies in production package.json');

    // TEST 06 & 07: startup & restart preserve existing log/stderr.log contents
    const sentinel = 'EXISTING_CUSTOMER_LOG_LINE_DO_NOT_TRUNCATE\n';
    fs.writeFileSync(stderrPath, sentinel, 'utf8');
    fs.symlinkSync(path.resolve('views'), path.join(tmpTree, 'views'));
    fs.symlinkSync(path.resolve('public'), path.join(tmpTree, 'public'));

    const { app } = await createCmsApp({ appRoot: tmpTree, skipAutoReload: true, consoleLogging: false });
    await app.ready();

    // TEST 14: public HTTP access to /log/stderr.log is denied (403 or 404)
    const logResp = await app.inject({ method: 'GET', url: '/log/stderr.log' });
    assert.ok(logResp.statusCode === 403 || logResp.statusCode === 404, `Expected 403/404 for /log/stderr.log, got ${logResp.statusCode}`);

    await app.close();
    assert.ok(fs.readFileSync(stderrPath, 'utf8').includes(sentinel), 'Existing stderr.log content must be preserved across startup/shutdown');

    // TEST 13: missing log directory is safely recreated non-destructively when booting
    fs.rmSync(path.join(tmpTree, 'log'), { recursive: true, force: true });
    const app2 = await createCmsApp({ appRoot: tmpTree, skipAutoReload: true, consoleLogging: false });
    await app2.app.ready();
    await app2.app.close();
    assert.equal(fs.existsSync(path.join(tmpTree, 'log')), true, 'Expected missing log/ directory to be recreated safely');

    // TEST 02 & 12: production .gitignore preserves log/stderr.log while ignoring private/shared/other logs
    const gitignore = fs.readFileSync(path.join(tmpTree, '.gitignore'), 'utf8');
    assert.ok(gitignore.includes('!log/stderr.log'), 'Expected .gitignore to allow log/stderr.log');
    assert.ok(gitignore.includes('private/') && gitignore.includes('shared/'), 'Expected private/ and shared/ ignored');
  } finally {
    fs.rmSync(tmpTree, { recursive: true, force: true });
  }
});
