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

test('windowOpenTarget: the app\'s uploaded files open in a window of their own; other links as before', () => {
  const { windowOpenTarget } = require('../src/urls');
  const file = `${ORIGIN}/api/files/0b6f1c84-7d3a-4c1e-9a52-3f8e2d1b6c70/9e2d4a17-5b6c-4f80-8d13-7a0c2e9f4b61`;
  assert.equal(windowOpenTarget(file, ORIGIN), 'file');
  assert.equal(windowOpenTarget(`${ORIGIN}/p/123`, ORIGIN), 'app');
  assert.equal(windowOpenTarget(`${ORIGIN}/api/files/x/y`, ORIGIN), 'app');
  assert.equal(windowOpenTarget(`${ORIGIN}/api/files/0b6f1c84-7d3a-4c1e-9a52-3f8e2d1b6c70/9e2d4a17-5b6c-4f80-8d13-7a0c2e9f4b61/extra`, ORIGIN), 'app');
  assert.equal(windowOpenTarget('https://example.com/api/files/0b6f1c84-7d3a-4c1e-9a52-3f8e2d1b6c70/9e2d4a17-5b6c-4f80-8d13-7a0c2e9f4b61', ORIGIN), 'external');
  assert.equal(windowOpenTarget('javascript:alert(1)', ORIGIN), 'blocked');
});

test('isCloseShortcut: Cmd+W on a Mac, Ctrl+W elsewhere, key down only', () => {
  const { isCloseShortcut } = require('../src/urls');
  const key = (o) => ({ type: 'keyDown', key: 'w', meta: false, control: false, shift: false, alt: false, ...o });
  assert.equal(isCloseShortcut(key({ meta: true }), true), true);
  assert.equal(isCloseShortcut(key({ key: 'W', meta: true }), true), true);
  assert.equal(isCloseShortcut(key({ control: true }), true), false);
  assert.equal(isCloseShortcut(key({ control: true }), false), true);
  assert.equal(isCloseShortcut(key({ meta: true }), false), false);
  assert.equal(isCloseShortcut(key({ meta: true, shift: true }), true), false);
  assert.equal(isCloseShortcut(key({ meta: true, type: 'keyUp' }), true), false);
  assert.equal(isCloseShortcut(key({ meta: true, key: 'q' }), true), false);
});

test('fileWindowNavigation: a file window stays on the app\'s files; other app pages go to the main window, other sites to the browser', () => {
  const { fileWindowNavigation } = require('../src/urls');
  const file = `${ORIGIN}/api/files/0b6f1c84-7d3a-4c1e-9a52-3f8e2d1b6c70/9e2d4a17-5b6c-4f80-8d13-7a0c2e9f4b61`;
  assert.equal(fileWindowNavigation(file, ORIGIN), 'stay');
  assert.equal(fileWindowNavigation(`${ORIGIN}/p/123`, ORIGIN), 'main');
  assert.equal(fileWindowNavigation(`${ORIGIN}/`, ORIGIN), 'main');
  assert.equal(fileWindowNavigation(`${ORIGIN}/api/files/x/y`, ORIGIN), 'main');
  assert.equal(fileWindowNavigation('https://github.com/a', ORIGIN), 'external');
  assert.equal(fileWindowNavigation('mailto:a@example.com', ORIGIN), 'external');
  assert.equal(fileWindowNavigation('file:///etc/passwd', ORIGIN), 'blocked');
});
