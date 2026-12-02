// The bridge of the desktop app (desktop/src/preload.js). It exists only
// inside the ErNation desktop window, on the app's own origin; in a browser
// window.ernationDesktop is undefined.

export {};

declare global {
  /** What the desktop shell's updater is doing (pushed on the `update:state` channel). */
  interface ErnationUpdateState {
    status: 'idle' | 'checking' | 'downloading' | 'ready' | 'installing' | 'error';
    version?: string;
    notes?: string;
    message?: string;
  }

  interface ErnationDesktop {
    /** The shell's own version (desktop/package.json). */
    readonly version: string;
    /** Node's platform name: 'darwin', 'win32', … */
    readonly platform: string;
    /**
     * True when the shell asks Stay / Leave itself when the page refuses to unload
     * (`will-prevent-unload`); older shells lack it and would cancel the close silently.
     */
    readonly leaveGuard?: boolean;
    /** Calls `cb` with every update state, the latest one at once; returns an unsubscribe function. */
    onUpdate(cb: (state: ErnationUpdateState) => void): () => void;
    /** Quits, installs the downloaded version and reopens the app. */
    installUpdate(): Promise<unknown>;
    /** Checks GitHub Releases now. */
    checkUpdate(): Promise<unknown>;
    /**
     * Opens Google sign-in in the system browser (Google refuses embedded
     * windows); the shell signs in when the browser hands back. Older
     * shells lack it and follow the link instead. Resolves true once the
     * browser was opened (false when it could not be, null off the app's page).
     */
    googleSignIn?(): Promise<boolean | null>;
    /**
     * Gives up the pending Google sign-in (Vazgeç, the wait ran out): the shell
     * and the server refuse its browser tab from then on. Older shells lack it.
     */
    googleCancel?(): Promise<unknown>;
    /**
     * Brings the app's window to the front (shown, focused): a system notification's click
     * (Plan 6 Task 7, F28). Shells 0.1.0–0.1.3 lack it; the app then calls window.focus().
     */
    focusWindow?(): Promise<unknown>;
  }

  interface Window {
    ernationDesktop?: ErnationDesktop;
  }
}
