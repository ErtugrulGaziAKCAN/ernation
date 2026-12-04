'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { permissionAllowed, sensitivePath } = require('../src/permissions');

// What a page of the app may use (main.js's permission handlers). The plain ones (clipboard,
// notifications, full screen) for the app's own origin; `fileSystem` (Plan 9 Task 7: the
// whole-workspace export writes its ZIP parts into a folder the owner picks) only for the app's
// main window, its top frame on the app's origin, a writable directory, and never a folder
// Chromium calls sensitive (home, root, app data, system folders): Electron routes that check to
// this handler too (review round 1, F3).

const ORIGIN = 'https://ernation.test';
const HOME = '/Users/deniz';
const ROOTS = {
  path: path.posix,
  // Refused as themselves (a folder under them is fine), and refused with everything under them.
  exact: [HOME, '/Users', '/Volumes'],
  under: [`${HOME}/Library`, '/System', '/Library', '/Applications', '/usr', '/bin', '/sbin', '/etc', '/private', '/var'],
};
const MAIN = { id: 'main', url: `${ORIGIN}/p/1` };
const FILE_WINDOW = { id: 'file', url: `${ORIGIN}/api/files/a/b` };
const ask = (over = {}) => ({
  permission: 'fileSystem',
  origin: ORIGIN,
  contents: MAIN,
  mainContents: MAIN,
  details: { requestingUrl: `${ORIGIN}/p/1`, isMainFrame: false, filePath: `${HOME}/Downloads/Yedek`, isDirectory: true, fileAccessType: 'writable' },
  roots: ROOTS,
  ...over,
});
const withDetails = (d) => ask({ details: { ...ask().details, ...d } });

test('the plain permissions are the app origin’s only; anything else is refused', () => {
  for (const permission of ['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'fullscreen']) {
    assert.equal(permissionAllowed(ask({ permission, details: { requestingUrl: `${ORIGIN}/`, isMainFrame: true } })), true, permission);
    assert.equal(permissionAllowed(ask({ permission, details: { requestingUrl: 'https://evil.example/', isMainFrame: true } })), false, permission);
  }
  for (const permission of ['media', 'geolocation', 'openExternal', 'hid', 'unknown']) assert.equal(permissionAllowed(ask({ permission })), false, permission);
});

test('fileSystem: a writable folder the owner picked, asked by the app’s main window on the app’s origin', () => {
  assert.equal(permissionAllowed(ask()), true);
  // A folder on an external disk is fine; /Volumes itself is not.
  assert.equal(permissionAllowed(withDetails({ filePath: '/Volumes/Disk/Yedekler' })), true);
  assert.equal(permissionAllowed(withDetails({ filePath: '/Volumes' })), false);
});

test('fileSystem is refused for another window, another origin, a cross-origin frame or an empty requesting URL', () => {
  assert.equal(permissionAllowed(ask({ contents: FILE_WINDOW })), false);
  assert.equal(permissionAllowed(ask({ mainContents: null })), false);
  assert.equal(permissionAllowed(withDetails({ requestingUrl: 'https://evil.example/' })), false);
  assert.equal(permissionAllowed(withDetails({ requestingUrl: '' })), false);
  assert.equal(permissionAllowed(withDetails({ requestingUrl: undefined })), false);
  assert.equal(permissionAllowed(withDetails({ embeddingOrigin: 'https://evil.example' })), false);
  // The window's top document left the app (it never should): refused too.
  assert.equal(permissionAllowed(ask({ contents: { id: 'main', url: 'https://evil.example/' }, mainContents: { id: 'main', url: 'https://evil.example/' } })), false);
});

test('fileSystem is refused for a file, a read-only grant or no path', () => {
  assert.equal(permissionAllowed(withDetails({ isDirectory: false })), false);
  assert.equal(permissionAllowed(withDetails({ isDirectory: undefined })), false);
  assert.equal(permissionAllowed(withDetails({ fileAccessType: 'readable' })), false);
  assert.equal(permissionAllowed(withDetails({ fileAccessType: undefined })), false);
  assert.equal(permissionAllowed(withDetails({ filePath: '' })), false);
  assert.equal(permissionAllowed(withDetails({ filePath: 'Downloads' })), false, 'a relative path');
});

test('fileSystem is refused for home, the root, app data and system folders, and anything under the blocked ones', () => {
  for (const p of [HOME, `${HOME}/`, '/', '/Users', `${HOME}/Library`, `${HOME}/Library/Application Support/ErNation/Partitions`, '/System/Library', '/usr/local', '/etc', '/Volumes', '/private/tmp', `${HOME}/Downloads/../Library/x`]) {
    assert.equal(sensitivePath(p, ROOTS), true, p);
    assert.equal(permissionAllowed(withDetails({ filePath: p })), false, p);
  }
  for (const p of [`${HOME}/Downloads`, `${HOME}/Desktop/Dışa aktarma`, `${HOME}/Documents`, `${HOME}/Library2`]) assert.equal(sensitivePath(p, ROOTS), false, p);
});

test('Windows paths: drive roots, the profile, AppData and Windows are refused; a folder under Downloads is not', () => {
  const win = { path: path.win32, exact: ['C:\\Users\\deniz', 'C:\\Users'], under: ['C:\\Users\\deniz\\AppData', 'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData'] };
  for (const p of ['C:\\', 'D:\\', 'C:\\Users\\deniz', 'c:\\users\\DENIZ\\appdata\\Roaming\\ErNation', 'C:\\Windows\\System32', 'C:\\Program Files\\x']) assert.equal(sensitivePath(p, win), true, p);
  assert.equal(sensitivePath('C:\\Users\\deniz\\Downloads\\Yedek', win), false);
  assert.equal(permissionAllowed(ask({ roots: win, details: { ...ask().details, filePath: 'C:\\Users\\deniz\\Downloads\\Yedek' } })), true);
  assert.equal(permissionAllowed(ask({ roots: win, details: { ...ask().details, filePath: 'C:\\Users\\deniz' } })), false);
});
