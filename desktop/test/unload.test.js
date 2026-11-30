'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { unloadDialog, onWillPreventUnload } = require('../src/unload');

// Closing or reloading the window while the page has unsynced edits (F2): the web app's
// beforeunload refuses the unload, which Electron reports as `will-prevent-unload` (a browser
// would show its own prompt; Electron shows nothing). The app asks in a native dialog: Stay (the
// default, and what Esc picks) keeps the window; Leave lets it close (the edits stay on the device).

test('the dialog speaks the system language: Turkish for tr, English otherwise; Stay is the default and the cancel', () => {
  const tr = unloadDialog('tr-TR');
  assert.equal(tr.detail, 'Kaydedilmemiş değişiklikler var. Bağlantı gelince gönderilecek; şimdi çıkarsan bu cihazda saklanır.');
  assert.deepEqual(tr.buttons, ['Sayfada kal', 'Yine de çık']);
  const en = unloadDialog('en-US');
  assert.equal(en.detail, "You have unsynced changes. They'll be sent when you're back online; if you leave now they stay on this device.");
  assert.deepEqual(en.buttons, ['Stay', 'Leave anyway']);
  assert.deepEqual(unloadDialog(undefined).buttons, en.buttons);
  for (const d of [tr, en]) {
    assert.equal(d.defaultId, 0);
    assert.equal(d.cancelId, 0);
    assert.equal(d.type, 'warning');
  }
});

test('Leave lets the window unload (preventDefault on will-prevent-unload); Stay keeps it', () => {
  const win = {};
  let prevented = 0;
  const event = { preventDefault: () => prevented++ };
  onWillPreventUnload(event, { win, locale: 'tr', showMessageBoxSync: (w, opts) => (assert.equal(w, win), assert.equal(opts.buttons.length, 2), 1) });
  assert.equal(prevented, 1);
  onWillPreventUnload(event, { win, locale: 'tr', showMessageBoxSync: () => 0 });
  assert.equal(prevented, 1);
});

test('main.js asks on will-prevent-unload for the app window', () => {
  const src = require('node:fs').readFileSync(require.resolve('../src/main.js'), 'utf8');
  assert.match(src, /webContents\.on\('will-prevent-unload'/);
  assert.match(src, /onWillPreventUnload\(/);
});

test('N5: Stay during an update restart puts the bar back to "ready to restart"; other states are left alone', () => {
  const { updateAfterStay } = require('../src/unload');
  assert.deepEqual(updateAfterStay({ status: 'installing', version: '1.2.0' }, 'Notlar'), { status: 'ready', version: '1.2.0', notes: 'Notlar' });
  const ready = { status: 'ready', version: '1.2.0' };
  assert.equal(updateAfterStay(ready, undefined), ready);
  const idle = { status: 'idle' };
  assert.equal(updateAfterStay(idle, undefined), idle);
  // The handler says which button was chosen.
  assert.equal(onWillPreventUnload({ preventDefault() {} }, { win: {}, locale: 'en', showMessageBoxSync: () => 0 }), 'stay');
  assert.equal(onWillPreventUnload({ preventDefault() {} }, { win: {}, locale: 'en', showMessageBoxSync: () => 1 }), 'leave');
});

test('N5: main.js resets the bar when the restart was stayed, and a second "Restart" quits again for the install already handed over', () => {
  const src = require('node:fs').readFileSync(require.resolve('../src/main.js'), 'utf8');
  assert.match(src, /=== 'stay' && update\.status === 'installing'/);
  assert.match(src, /updateAfterStay\(update/);
  assert.match(src, /if \(handedOver\) \{[\s\S]{0,200}?app\.quit\(\);\s*return update;/);
});
