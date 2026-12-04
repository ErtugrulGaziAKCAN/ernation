'use strict';

// Files a page hands over (Plan 5 Task 7: a chart's "PNG olarak indir" / "SVG olarak indir", a
// blob: link with `download`; the PDF viewer's own Save button; Plan 6 Task 9's export: a ZIP, a
// CSV or a Markdown file; Plan 9 Task 7's whole-workspace export: ZIP parts named
// `ErNation-YYYY-MM-DD-parca-<n>-<total>.zip`, saved one after another, each dialog titled
// "Parça n/total" so the owner knows which one it asks about). Electron emits `will-download` on
// the session. A window's download gets Electron's own Save dialog (`setSaveDialogOptions`): over
// that window (the main one or a file window), without blocking the main process. The PDF viewer
// runs in a guest page with no window of its own, so its download is stopped, asked about over
// the file window it sits in, and downloaded again to the path chosen (re-review N3). The dialog
// starts in Downloads with the page's file name; a cancel saves nothing.

const path = require('node:path');

const FILTERS = {
  png: [{ name: 'PNG', extensions: ['png'] }],
  svg: [{ name: 'SVG', extensions: ['svg'] }],
  zip: [{ name: 'ZIP', extensions: ['zip'] }],
  csv: [{ name: 'CSV', extensions: ['csv'] }],
  md: [{ name: 'Markdown', extensions: ['md'] }],
};

/** A part of the whole-workspace export (web/src/io/workspace-export.ts `partName`). */
const PART = /^ErNation-\d{4}-\d{2}-\d{2}-parca-([1-9]\d*)-([1-9]\d*)\.zip$/;

/** "Parça n/total" for a system locale (`app.getLocale()`): Turkish for tr, English otherwise. */
function partTitle(n, total, locale) {
  const tr = typeof locale === 'string' && locale.toLowerCase().startsWith('tr');
  return `${tr ? 'Parça' : 'Part'} ${n}/${total}`;
}

/**
 * The Save dialog's options for `filename` (only its last part: a name never leaves the folder); a
 * part of the whole-workspace export is titled with its number (`message` too: macOS shows no title).
 */
function saveDialog(filename, downloads, locale) {
  const name = path.basename(String(filename || '').replace(/\\/g, '/')) || 'download';
  const filters = FILTERS[path.extname(name).slice(1).toLowerCase()];
  const part = PART.exec(name);
  const title = part ? partTitle(part[1], part[2], locale) : null;
  return { defaultPath: path.join(downloads, name), ...(filters ? { filters } : {}), ...(title ? { title, message: title } : {}) };
}

/**
 * The session's `will-download` handler. `fromWebContents`: the window a page's contents belong to
 * (BrowserWindow.fromWebContents); `showSaveDialog`: the asynchronous dialog (dialog.showSaveDialog);
 * `locale`: the system locale (app.getLocale) for a part's title.
 */
function createDownloadHandler({ downloads, fromWebContents, showSaveDialog, locale = () => undefined }) {
  /** URL → the path chosen for its next download (the PDF viewer's, downloaded again). */
  const chosen = new Map();
  return (event, item, contents) => {
    const url = item.getURL();
    if (chosen.has(url)) {
      item.setSavePath(chosen.get(url));
      chosen.delete(url);
      return;
    }
    const options = saveDialog(item.getFilename(), downloads(), locale());
    const own = contents ? fromWebContents(contents) : null;
    const host = !own && contents && contents.hostWebContents ? fromWebContents(contents.hostWebContents) : null;
    // A guest page's file (not a blob, which a second download could not read) is asked over its window.
    if (host && !url.startsWith('blob:')) {
      event.preventDefault();
      showSaveDialog(host, options).then((r) => {
        if (r.canceled || !r.filePath) return;
        chosen.set(url, r.filePath);
        host.webContents.downloadURL(url);
      }, () => {});
      return;
    }
    item.setSaveDialogOptions(options);
  };
}

module.exports = { saveDialog, createDownloadHandler };
