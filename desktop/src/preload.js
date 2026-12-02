'use strict';

// The bridge the web app reads as window.ernationDesktop. A sandboxed preload
// can only require 'electron', so the app origin and version come from the
// main process through additionalArguments. The bridge exists only on the
// app's own origin; any other page gets nothing.

const { contextBridge, ipcRenderer } = require('electron');

function arg(name) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

const origin = arg('ernation-origin');

if (origin && location.origin === origin) {
  const listeners = new Set();
  let last = null;
  ipcRenderer.on('update:state', (_event, state) => {
    last = state;
    for (const cb of listeners) cb(state);
  });

  contextBridge.exposeInMainWorld('ernationDesktop', {
    version: arg('ernation-version'),
    platform: process.platform,
    /** This shell asks Stay / Leave when the page refuses to unload (main.js, will-prevent-unload). */
    leaveGuard: true,
    /** Calls `cb` with every update state (the latest one at once); returns an unsubscribe function. */
    onUpdate(cb) {
      if (typeof cb !== 'function') return () => {};
      listeners.add(cb);
      if (last) cb(last);
      return () => { listeners.delete(cb); };
    },
    installUpdate: () => ipcRenderer.invoke('update:install'),
    checkUpdate: () => ipcRenderer.invoke('update:check'),
    /** Opens Google sign-in in the system browser; the app signs in when the browser hands back (ernation://). */
    googleSignIn: () => ipcRenderer.invoke('auth:google'),
    /** Gives up the pending Google sign-in (Vazgeç, the page's timeout): its browser tab can no longer sign the app in. */
    googleCancel: () => ipcRenderer.invoke('auth:google-cancel'),
    /** Brings the window to the front (shown and focused): a system notification's click (Plan 6 Task 7). */
    focusWindow: () => ipcRenderer.invoke('window:focus'),
  });

  // The web app's CSS makes room for the macOS window buttons and a drag area.
  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.dataset.desktop = process.platform;
  });
}
