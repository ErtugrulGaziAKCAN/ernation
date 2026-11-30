'use strict';

// The app menu: Electron's roles only. The Edit menu (undo, copy, paste …) and the View menu
// (reload ⌘R, zoom ⌘0 / ⌘+ / ⌘-, the developer tools, full screen) keep their default keys.
// Every other key reaches the web app: ⌘T / ⌘W / ⌘⇧T (tabs), ⌘\ (sidebar), ⌘L (copy link),
// ⌘F (find in page), ⌘[ / ⌘] (back, forward), ⌘⇧U (parent page), ⌘N (new page), ⌘⇧L
// (light/dark). So there is no Close item (⌘W closes a tab) and no New Window item (⌘N makes a
// page); test/menu.test.js checks that no menu key takes one of the app's.

function menuTemplate(isMac) {
  return [
    ...(isMac ? [{ role: 'appMenu' }] : [{ label: 'File', submenu: [{ role: 'quit' }] }]),
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, ...(isMac ? [{ type: 'separator' }, { role: 'front' }] : [])] },
  ];
}

module.exports = { menuTemplate };
