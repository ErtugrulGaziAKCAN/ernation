'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { appOrigin, classify, DEFAULT_ORIGIN } = require('../src/urls');

const ORIGIN = 'https://ernation.chairman-atlas.workers.dev';

test('the default origin is the live site', () => {
  assert.equal(DEFAULT_ORIGIN, ORIGIN);
  assert.equal(appOrigin({}), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: '' }), ORIGIN);
});

test('ERNATION_URL is honoured only for localhost and workers.dev', () => {
  assert.equal(appOrigin({ ERNATION_URL: 'https://evil.example.com' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'http://localhost:8787' }), 'http://localhost:8787');
  assert.equal(appOrigin({ ERNATION_URL: 'http://localhost:8787/p/abc?x=1' }), 'http://localhost:8787');
  assert.equal(appOrigin({ ERNATION_URL: 'https://staging.workers.dev' }), 'https://staging.workers.dev');
  assert.equal(appOrigin({ ERNATION_URL: 'https://ernation.someone.workers.dev' }), 'https://ernation.someone.workers.dev');
  // Lookalikes, wrong schemes, credentials and plain hosts fall back to the default.
  assert.equal(appOrigin({ ERNATION_URL: 'http://ernation.workers.dev' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'https://localhost:8787' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'http://localhost' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'https://workers.dev' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'https://evilworkers.dev' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'https://x.workers.dev.evil.com' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'https://user:pw@x.workers.dev' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'http://localhost.evil.com:8787' }), ORIGIN);
  assert.equal(appOrigin({ ERNATION_URL: 'not a url' }), ORIGIN);
});

test('classify: same origin is the app, web and mail links are external, the rest is blocked', () => {
  assert.equal(classify(`${ORIGIN}/p/123`, ORIGIN), 'app');
  assert.equal(classify(`${ORIGIN}/`, ORIGIN), 'app');
  assert.equal(classify('https://github.com', ORIGIN), 'external');
  assert.equal(classify('http://example.com/a', ORIGIN), 'external');
  assert.equal(classify('mailto:someone@example.com', ORIGIN), 'external');
  assert.equal(classify('http://ernation.chairman-atlas.workers.dev/p/1', ORIGIN), 'external');
  assert.equal(classify('file:///etc/passwd', ORIGIN), 'blocked');
  assert.equal(classify('javascript:alert(1)', ORIGIN), 'blocked');
  assert.equal(classify('data:text/html,<b>x</b>', ORIGIN), 'blocked');
  assert.equal(classify('not a url', ORIGIN), 'blocked');
  assert.equal(classify('http://localhost:8787/login', 'http://localhost:8787'), 'app');
});
