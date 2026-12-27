import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { CMS_VERSION, PRODUCT_NAME } from '../src/core/constants.js';
import { buildViewContext } from '../src/core/view-context.js';

test('admin views show the running release despite stale configuration or a pending restart', () => {
  const data = { cmsVersion: '1.1.1', activePointer: { activeVersion: '9.9.9-build' } };
  const view = buildViewContext(data);
  assert.equal(view.cmsVersion, CMS_VERSION);
  assert.equal(view.productName, PRODUCT_NAME);
  assert.equal(data.cmsVersion, '1.1.1');
  assert.equal(buildViewContext({}).cmsVersion, CMS_VERSION);
  assert.equal(buildViewContext({ productName: 'Custom' }).productName, 'Custom');
});

test('compiled CMS version matches the release package', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(CMS_VERSION, pkg.version);
});
