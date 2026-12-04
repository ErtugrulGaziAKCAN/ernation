'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { saveDialog, createDownloadHandler } = require('../src/downloads');

// Saving a file a page hands over (a chart's "PNG olarak indir" / "SVG olarak indir": a blob: link
// with `download`, Plan 5 Task 7; the PDF viewer's own Save button). Electron emits `will-download`
// on the session. A window's download gets its Save dialog from Electron (`setSaveDialogOptions`:
// over that window, without blocking the main process). The PDF viewer's guest page has no window
// of its own: that download asks over the file window it sits in, then downloads again to the path
// chosen (re-review N3). The dialog starts in Downloads with the page's file name.

const DOWNLOADS = path.join('/Users', 'deniz', 'Downloads');
const FILE_URL = 'https://ernation.test/api/files/p1/f1';

function item(filename, url = 'blob:https://ernation.test/1') {
  const calls = [];
  return { calls, getFilename: () => filename, getURL: () => url, setSaveDialogOptions: (o) => calls.push(['options', o]), setSavePath: (p) => calls.push(['save', p]), cancel: () => calls.push(['cancel']) };
}
const event = () => {
  const e = { prevented: 0, preventDefault: () => e.prevented++ };
  return e;
};

function harness(answer) {
  const asked = [];
  const downloads = [];
  const mainWin = { id: 'main' };
  const fileWin = { id: 'file', webContents: { downloadURL: (u) => downloads.push(u) } };
  const page = { id: 'page' };
  const fileContents = { id: 'file-contents' };
  const guest = { id: 'pdf-guest', hostWebContents: fileContents };
  const windows = new Map([[page, mainWin], [fileContents, fileWin]]);
  const handle = createDownloadHandler({
    downloads: () => DOWNLOADS,
    fromWebContents: (c) => windows.get(c) ?? null,
    showSaveDialog: (w, o) => (asked.push([w, o]), Promise.resolve(answer)),
  });
  return { handle, asked, downloads, page, guest, fileWin };
}

test('the Save dialog starts in Downloads with the file name, a filter by its extension (PNG, SVG, ZIP, CSV, Markdown)', () => {
  assert.deepEqual(saveDialog('Durum grafiği.png', DOWNLOADS), {
    defaultPath: path.join(DOWNLOADS, 'Durum grafiği.png'),
    filters: [{ name: 'PNG', extensions: ['png'] }],
  });
  assert.deepEqual(saveDialog('Durum grafiği.svg', DOWNLOADS).filters, [{ name: 'SVG', extensions: ['svg'] }]);
  // The export's files (Plan 6 Task 9): a ZIP, a CSV, a Markdown page.
  assert.deepEqual(saveDialog('Proje.zip', DOWNLOADS).filters, [{ name: 'ZIP', extensions: ['zip'] }]);
  assert.deepEqual(saveDialog('Görevler.CSV', DOWNLOADS).filters, [{ name: 'CSV', extensions: ['csv'] }]);
  assert.deepEqual(saveDialog('Toplantı notları.md', DOWNLOADS).filters, [{ name: 'Markdown', extensions: ['md'] }]);
  assert.equal(saveDialog('notlar.txt', DOWNLOADS).filters, undefined);
  // A name cannot leave the folder; an empty one gets a plain name.
  assert.equal(saveDialog('../../etc/passwd', DOWNLOADS).defaultPath, path.join(DOWNLOADS, 'passwd'));
  assert.equal(saveDialog('', DOWNLOADS).defaultPath, path.join(DOWNLOADS, 'download'));
});

test("a window's download gets Electron's own Save dialog (setSaveDialogOptions): no blocking dialog of ours", () => {
  const h = harness({ canceled: false, filePath: '/tmp/x.png' });
  const e = event();
  const chart = item('Durum grafiği.png');
  h.handle(e, chart, h.page);
  assert.deepEqual(chart.calls, [['options', saveDialog('Durum grafiği.png', DOWNLOADS)]]);
  assert.equal(e.prevented, 0);
  assert.deepEqual(h.asked, []);
});

test("the PDF viewer's download asks over its file window, then downloads to the path chosen; a cancel downloads nothing", async () => {
  const chosen = path.join('/tmp', 'rapor.pdf');
  const h = harness({ canceled: false, filePath: chosen });
  const e = event();
  const pdf = item('rapor.pdf', FILE_URL);
  h.handle(e, pdf, h.guest);
  assert.equal(e.prevented, 1);
  assert.equal(h.asked[0][0], h.fileWin);
  assert.equal(h.asked[0][1].defaultPath, path.join(DOWNLOADS, 'rapor.pdf'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.downloads, [FILE_URL]);
  // The download again, from the file window: saved where the dialog said, without a second dialog.
  const again = item('rapor.pdf', FILE_URL);
  h.handle(event(), again, { id: 'file-contents-again' });
  assert.deepEqual(again.calls, [['save', chosen]]);
  // Only once: a later download of the same file asks again.
  const later = item('rapor.pdf', FILE_URL);
  h.handle(event(), later, h.page);
  assert.equal(later.calls[0][0], 'options');

  const c = harness({ canceled: true });
  c.handle(event(), item('rapor.pdf', FILE_URL), c.guest);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(c.downloads, []);
});

test('a download with no window to show it over falls back to Electron’s dialog', () => {
  const h = harness({ canceled: false, filePath: '/tmp/y' });
  const lone = item('a.svg');
  h.handle(event(), lone, { id: 'nobody' });
  assert.equal(lone.calls[0][0], 'options');
  // A blob from the guest page cannot be fetched again: Electron's dialog too.
  const blob = item('b.svg', 'blob:https://ernation.test/2');
  h.handle(event(), blob, h.guest);
  assert.equal(blob.calls[0][0], 'options');
});

test('a part of the whole-workspace export gets "Parça n/total" as its Save dialog title, and the ZIP filter (Plan 9 Task 7, F35)', () => {
  const name = 'ErNation-2026-12-04-parca-2-3.zip';
  assert.deepEqual(saveDialog(name, DOWNLOADS, 'tr-TR'), {
    defaultPath: path.join(DOWNLOADS, name),
    filters: [{ name: 'ZIP', extensions: ['zip'] }],
    title: 'Parça 2/3',
    message: 'Parça 2/3',
  });
  assert.equal(saveDialog(name, DOWNLOADS, 'en-US').title, 'Part 2/3');
  assert.equal(saveDialog(name, DOWNLOADS).title, 'Part 2/3');
  // Any other ZIP (a page's export) keeps the plain dialog.
  for (const other of ['Proje.zip', 'ErNation-2026-12-04-parca-2.zip', 'ErNation-2026-12-04-parca-0-3.zip', 'x-ErNation-2026-12-04-parca-1-1.zip']) {
    assert.equal(saveDialog(other, DOWNLOADS, 'tr').title, undefined, other);
  }
  // The window's download carries it through setSaveDialogOptions, with no dialog of ours.
  const asked = [];
  const handle = createDownloadHandler({ downloads: () => DOWNLOADS, locale: () => 'tr', fromWebContents: () => ({ id: 'main' }), showSaveDialog: (w, o) => (asked.push([w, o]), Promise.resolve({ canceled: true })) });
  const part = item(name);
  handle(event(), part, { id: 'page' });
  assert.deepEqual(part.calls, [['options', saveDialog(name, DOWNLOADS, 'tr')]]);
  assert.equal(part.calls[0][1].title, 'Parça 2/3');
  assert.deepEqual(asked, []);
});
