'use strict';

// Files the page hands over (Plan 5 Task 7: a chart's "PNG olarak indir" / "SVG olarak indir", a
// blob: link with `download`). Electron emits `will-download` on the session; without a save path
// it would fall back to its own routine. The app asks where to save in a native Save dialog that
// starts in Downloads with the page's file name; cancelling it cancels the download.

const path = require('node:path');

const FILTERS = {
  png: [{ name: 'PNG', extensions: ['png'] }],
  svg: [{ name: 'SVG', extensions: ['svg'] }],
};

/** The Save dialog's options for `filename` (only its last part: a name never leaves the folder). */
function saveDialog(filename, downloads) {
  const name = path.basename(String(filename || '').replace(/\\/g, '/')) || 'download';
  const filters = FILTERS[path.extname(name).slice(1).toLowerCase()];
  return { defaultPath: path.join(downloads, name), ...(filters ? { filters } : {}) };
}

/** `will-download`: save where the dialog says, or cancel. Called synchronously, as Electron requires. */
function onWillDownload(item, { win, downloads, showSaveDialogSync }) {
  const chosen = showSaveDialogSync(win, saveDialog(item.getFilename(), downloads));
  if (chosen) item.setSavePath(chosen);
  else item.cancel();
}

module.exports = { saveDialog, onWillDownload };
