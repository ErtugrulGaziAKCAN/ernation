'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { saveDialog, onWillDownload } = require('../src/downloads');

// Saving a file the page hands over (a chart's "PNG olarak indir" / "SVG olarak indir": a blob:
// link with `download`, Plan 5 Task 7). Electron emits `will-download` on the session; the app asks
// where to save it in a native Save dialog that starts in Downloads with the page's file name, and
// a cancelled dialog cancels the download (nothing is written).

const DOWNLOADS = path.join('/Users', 'deniz', 'Downloads');
const item = (filename) => {
  const calls = [];
  return { calls, getFilename: () => filename, setSavePath: (p) => calls.push(['save', p]), cancel: () => calls.push(['cancel']) };
};

test('the Save dialog starts in Downloads with the file name, a PNG or SVG filter by its extension', () => {
  assert.deepEqual(saveDialog('Durum grafiği.png', DOWNLOADS), {
    defaultPath: path.join(DOWNLOADS, 'Durum grafiği.png'),
    filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  assert.deepEqual(saveDialog('Durum grafiği.svg', DOWNLOADS).filters, [{ name: 'SVG', extensions: ['svg'] }]);
  assert.equal(saveDialog('notlar.txt', DOWNLOADS).filters, undefined);
  // A name cannot leave the folder; an empty one gets a plain name.
  assert.equal(saveDialog('../../etc/passwd', DOWNLOADS).defaultPath, path.join(DOWNLOADS, 'passwd'));
  assert.equal(saveDialog('', DOWNLOADS).defaultPath, path.join(DOWNLOADS, 'download'));
});

test('will-download saves where the dialog says; a cancelled dialog cancels the download', () => {
  const win = {};
  const chosen = path.join('/tmp', 'grafik.png');
  const saved = item('Durum grafiği.png');
  let asked = null;
  onWillDownload(saved, { win, downloads: DOWNLOADS, showSaveDialogSync: (w, o) => ((asked = [w, o]), chosen) });
  assert.equal(asked[0], win);
  assert.equal(asked[1].defaultPath, path.join(DOWNLOADS, 'Durum grafiği.png'));
  assert.deepEqual(saved.calls, [['save', chosen]]);

  const cancelled = item('Durum grafiği.svg');
  onWillDownload(cancelled, { win, downloads: DOWNLOADS, showSaveDialogSync: () => undefined });
  assert.deepEqual(cancelled.calls, [['cancel']]);
});
