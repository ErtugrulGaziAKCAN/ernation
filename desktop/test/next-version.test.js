'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { nextVersion } = require('../scripts/next-version.mjs');

test('no tags: the package version', () => {
  assert.equal(nextVersion('0.1.0', []), '0.1.0');
});

test('a tag equal to the package version: next patch', () => {
  assert.equal(nextVersion('0.1.0', ['v0.1.0']), '0.1.1');
});

test('a higher tag exists: highest tag with patch + 1', () => {
  assert.equal(nextVersion('0.1.0', ['v0.1.0', 'v0.3.4', 'v0.2.9']), '0.3.5');
});

test('invalid tags are ignored', () => {
  assert.equal(nextVersion('0.1.0', ['vfoo', 'v1.2', 'v9.9.9-beta', 'latest', 'v0.1.0.1']), '0.1.0');
});

test('a lower tag does not block a free package version', () => {
  assert.equal(nextVersion('0.2.0', ['v0.1.7']), '0.2.0');
});
