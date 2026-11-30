'use strict';

// Leaving the app window while the page has unsynced edits (F2). The web app's `beforeunload`
// refuses the unload (window close, reload, quit, the update's restart); a browser would show its
// own prompt, Electron instead emits `will-prevent-unload` on the window's webContents and shows
// nothing. This asks in a native dialog: Stay (default; Esc) keeps the window, Leave lets it go
// (the edits stay on this device and are sent the next time the page's room connects).

const TEXT = {
  tr: {
    title: 'Gönderilmemiş değişiklikler',
    detail: 'Kaydedilmemiş değişiklikler var. Bağlantı gelince gönderilecek; şimdi çıkarsan bu cihazda saklanır.',
    stay: 'Sayfada kal',
    leave: 'Yine de çık',
  },
  en: {
    title: 'Unsynced changes',
    detail: "You have unsynced changes. They'll be sent when you're back online; if you leave now they stay on this device.",
    stay: 'Stay',
    leave: 'Leave anyway',
  },
};

/** The dialog's options for a system locale (`app.getLocale()`): Turkish for tr, English otherwise. */
function unloadDialog(locale) {
  const t = typeof locale === 'string' && locale.toLowerCase().startsWith('tr') ? TEXT.tr : TEXT.en;
  return { type: 'warning', buttons: [t.stay, t.leave], defaultId: 0, cancelId: 0, noLink: true, title: t.title, message: t.title, detail: t.detail };
}

/** `will-prevent-unload`: Leave (button 1) lets the page unload; Stay keeps it. Returns 'leave' or 'stay'. */
function onWillPreventUnload(event, { win, locale, showMessageBoxSync }) {
  if (showMessageBoxSync(win, unloadDialog(locale)) === 1) {
    event.preventDefault();
    return 'leave';
  }
  return 'stay';
}

/**
 * Stay chosen while "Restart to update" was quitting (N5): the quit is cancelled, so the bar goes
 * back to "ready to restart" (the install stays handed over and waits for the app to exit). Any
 * other state is left as it is.
 */
function updateAfterStay(update, notes) {
  if (update.status !== 'installing') return update;
  return { status: 'ready', version: update.version, notes };
}

module.exports = { unloadDialog, onWillPreventUnload, updateAfterStay };
