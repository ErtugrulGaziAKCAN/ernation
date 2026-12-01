'use strict';

// The desktop app's Google sign-in, apart from Electron so it can be tested
// (main.js wires it to the IPC bridge, the window and the session). Only the
// latest attempt may finish: start() (also Tekrar dene) supersedes the earlier
// attempt and cancel() (Vazgeç, the page's timeout) drops it, in the shell's
// state store and on the server (POST /auth/desktop/cancel, so the browser's
// tab of that attempt gets a page saying the app cancelled it). A hand-back
// for any state but the pending one is ignored, so the app never switches
// accounts for an attempt the user gave up on.

const { createStateStore, failedSignInPath, handoffAction } = require('./handoff');

/**
 * `openExternal(url)` opens the system browser; `post(path, body)` posts JSON
 * to the app's origin through the window's session and resolves { status }.
 */
function createSignIn({ origin, openExternal, post, store = createStateStore() }) {
  /** Tells the server, best effort: the shell refuses these states either way. */
  const drop = () => {
    for (const state of store.clear()) {
      try {
        Promise.resolve(post('/auth/desktop/cancel', { state })).catch(() => {});
      } catch {
        // No network or no session yet: nothing to do.
      }
    }
  };

  return {
    /** Opens Google sign-in in the browser with a fresh state; resolves whether the browser opened. */
    async start() {
      drop();
      // derror=1: this shell shows a refusal handed back over ernation://auth?error=… (older shells cannot).
      const q = new URLSearchParams({ desktop: '1', dstate: store.issue(), derror: '1', next: '/' });
      try {
        await openExternal(`${origin}/auth/google/start?${q}`);
        return true;
      } catch {
        return false;
      }
    },
    /** The user stopped waiting (or the wait ran out): the pending attempt can no longer finish. */
    cancel() {
      drop();
      return true;
    },
    /** What an ernation:// link asks for (handoffAction); using up the pending state. */
    accept(url) {
      return handoffAction(url, store);
    },
    /** The path the window loads for an accepted link: the app, or the sign-in page with a refusal. */
    async target(action) {
      if (action.kind === 'failed') return failedSignInPath(action.error);
      let status = 0;
      try {
        status = (await post('/auth/desktop/redeem', { code: action.code })).status;
      } catch {
        status = 0;
      }
      // A spent or late code reads as "timed out, try again" on the sign-in page.
      if (status === 200) return '/';
      return failedSignInPath(status === 400 ? 'google-suresi-doldu' : 'google-hata');
    },
  };
}

module.exports = { createSignIn };
