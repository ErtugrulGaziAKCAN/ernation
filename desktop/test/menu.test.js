'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { menuTemplate } = require('../src/menu');

// The app menu (src/menu.js). A menu item's accelerator takes its key before the page sees it,
// so every key the web app handles itself must stay off the menu: ⌘L (copy link), ⌘F (find in
// page), ⌘[ / ⌘] (back, forward), ⌘⇧U (parent page), ⌘N (new page), ⌘⇧L (light/dark),
// ⌘T / ⌘W / ⌘⇧T (tabs) and ⌘\ (sidebar). The menu uses Electron's roles only; ROLE_KEYS lists
// the default accelerators of each role it uses, on macOS and elsewhere, as Electron 45 sets them
// (its role table: Hide ⌘H, Paste and Match Style ⌘⌥⇧V, Toggle Full Screen ⌃⌘F, …).

const ROLE_KEYS = {
  appmenu: ['CmdOrCtrl+H', 'CmdOrCtrl+Alt+H', 'CmdOrCtrl+Q'], // about, services, hide, hide others, show all, quit
  editmenu: ['CmdOrCtrl+Z', 'CmdOrCtrl+Shift+Z', 'CmdOrCtrl+Y', 'CmdOrCtrl+X', 'CmdOrCtrl+C', 'CmdOrCtrl+V', 'CmdOrCtrl+Alt+Shift+V', 'CmdOrCtrl+A'],
  viewmenu: ['CmdOrCtrl+R', 'CmdOrCtrl+Shift+R', 'CmdOrCtrl+Alt+I', 'CmdOrCtrl+Shift+I', 'CmdOrCtrl+0', 'CmdOrCtrl+Plus', 'CmdOrCtrl+-', 'Ctrl+CmdOrCtrl+F', 'F11'],
  minimize: ['CmdOrCtrl+M'],
  zoom: [], // the window's zoom (macOS), not the page's
  front: [],
  quit: ['CmdOrCtrl+Q'],
};

/** Every item of a template, submenus included. */
function items(template) {
  return template.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? items(item.submenu) : [])]);
}

/** The roles of a template, the submenu roles (editMenu, viewMenu …) expanded to their items. */
function keysOf(template) {
  return items(template).flatMap((item) => (item.role ? ROLE_KEYS[item.role.toLowerCase()] ?? [] : []));
}

const PAGE_KEYS = ['CmdOrCtrl+L', 'CmdOrCtrl+F', 'CmdOrCtrl+[', 'CmdOrCtrl+]', 'CmdOrCtrl+Shift+U', 'CmdOrCtrl+N', 'CmdOrCtrl+Shift+L', 'CmdOrCtrl+T', 'CmdOrCtrl+W', 'CmdOrCtrl+Shift+T', 'CmdOrCtrl+\\'];

for (const isMac of [true, false]) {
  const platform = isMac ? 'macOS' : 'Windows and Linux';

  test(`${platform}: the menu is made of roles, with no accelerator of its own`, () => {
    const template = menuTemplate(isMac);
    for (const item of items(template)) {
      assert.equal(item.accelerator, undefined, JSON.stringify(item));
      assert.ok(item.role || item.type === 'separator' || Array.isArray(item.submenu), JSON.stringify(item));
      if (item.role) assert.ok(item.role.toLowerCase() in ROLE_KEYS, `unknown role ${item.role}: add its default keys to ROLE_KEYS`);
    }
  });

  test(`${platform}: no menu key is one the web app handles`, () => {
    const taken = keysOf(menuTemplate(isMac));
    for (const key of PAGE_KEYS) assert.ok(!taken.includes(key), `${key} is taken by the menu`);
  });

  test(`${platform}: no New Window item; reload, zoom and the developer tools stay in the View menu`, () => {
    const roles = items(menuTemplate(isMac)).flatMap((item) => (item.role ? [item.role] : []));
    assert.ok(!roles.some((r) => /window/i.test(r) && r !== 'windowMenu'));
    assert.ok(roles.includes('viewMenu'));
    assert.ok(roles.includes('editMenu'));
    const taken = keysOf(menuTemplate(isMac));
    for (const key of ['CmdOrCtrl+R', 'CmdOrCtrl+0', 'CmdOrCtrl+Plus', 'CmdOrCtrl+-']) assert.ok(taken.includes(key), key);
  });
}

test('macOS keeps its app menu; Windows and Linux get a File menu with Quit', () => {
  assert.equal(menuTemplate(true)[0].role, 'appMenu');
  assert.equal(menuTemplate(false)[0].label, 'File');
  assert.deepEqual(menuTemplate(false)[0].submenu, [{ role: 'quit' }]);
});
