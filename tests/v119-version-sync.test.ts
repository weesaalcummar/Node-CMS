import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CMS_VERSION } from '../src/core/constants.js';

const ROOT = process.cwd();

test('Single authoritative CMS version stays synchronized across package.json, package-lock.json, constants.ts, and release metadata', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const relMetaPath = path.join(ROOT, 'docs', 'releases', `${pkg.version}.json`);

  assert.equal(CMS_VERSION, pkg.version, 'src/core/constants.ts CMS_VERSION must match package.json version');
  assert.equal(lock.version, pkg.version, 'package-lock.json root version must match package.json version');
  assert.equal(lock.packages?.['']?.version, pkg.version, 'package-lock.json packages[""].version must match package.json version');
  assert.equal(fs.existsSync(relMetaPath), true, `Missing release metadata file docs/releases/${pkg.version}.json`);

  const relMeta = JSON.parse(fs.readFileSync(relMetaPath, 'utf8'));
  assert.equal(relMeta.version, pkg.version, 'docs/releases/<version>.json version must match package.json version');
});
