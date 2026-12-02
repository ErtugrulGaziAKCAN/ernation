'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

// The bridge (src/preload.js) the web app reads as window.ernationDesktop. N1: it says the shell
// shows its own Stay / Leave dialog when the page refuses to unload (`leaveGuard: true`), so the
// web app blocks a close only in shells that ask; older shells lack the flag and close normally.

/** Runs preload.js with a stubbed electron and page; what it exposed (undefined when nothing). */
function loadPreload(pageOrigin, appOrigin = 'https://app.example.test', invoked = []) {
  const exposed = {};
  const electron = {
    contextBridge: { exposeInMainWorld: (key, api) => (exposed[key] = api) },
    ipcRenderer: { on() {}, invoke: async (channel) => (invoked.push(channel), null) },
  };
  const file = path.join(__dirname, '..', 'src', 'preload.js');
  const realLoad = Module._load;
  const saved = { argv: process.argv, location: global.location, window: global.window, document: global.document };
  Module._load = (request, ...rest) => (request === 'electron' ? electron : realLoad(request, ...rest));
  process.argv = [...saved.argv, `--ernation-origin=${appOrigin}`, '--ernation-version=9.9.9'];
  global.location = { origin: pageOrigin };
  global.window = { addEventListener() {} };
  global.document = { documentElement: { dataset: {} } };
  try {
    delete require.cache[require.resolve(file)];
    require(file);
  } finally {
    Module._load = realLoad;
    process.argv = saved.argv;
    global.location = saved.location;
    global.window = saved.window;
    global.document = saved.document;
  }
  return exposed.ernationDesktop;
}

test('the bridge says this shell shows the Stay / Leave dialog (leaveGuard: true), with its version and platform', () => {
  const bridge = loadPreload('https://app.example.test');
  assert.equal(bridge.leaveGuard, true);
  assert.equal(bridge.version, '9.9.9');
  assert.equal(bridge.platform, process.platform);
});

test('another origin gets no bridge at all', () => {
  assert.equal(loadPreload('https://elsewhere.example.test'), undefined);
});

test('the bridge can start and cancel Google sign-in (auth:google, auth:google-cancel)', async () => {
  const bridge = loadPreload('https://app.example.test');
  assert.equal(typeof bridge.googleSignIn, 'function');
  assert.equal(typeof bridge.googleCancel, 'function');
});

test('focusWindow asks the main process to bring the window forward (window:focus; Plan 6 Task 7)', async () => {
  const invoked = [];
  const bridge = loadPreload('https://app.example.test', 'https://app.example.test', invoked);
  assert.equal(typeof bridge.focusWindow, 'function');
  await bridge.focusWindow();
  assert.deepEqual(invoked, ['window:focus']);
});
