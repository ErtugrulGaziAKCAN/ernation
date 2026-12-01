import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { messages, useT } from '../i18n';

// The centred column of the sign-in and join pages.

export function AuthCard({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  return (
    <div className="auth-page">
      <div className="auth-card">
        <img className="auth-mark" src="/favicon.svg" alt="" width={44} height={44} />
        <h1 className="auth-title">{title}</h1>
        <p className="auth-subtitle">{subtitle}</p>
        {children}
      </div>
    </div>
  );
}

/** Wait for a paint so a "busy" label shows before the 600k-round key derivation starts. */
export const nextPaint = () => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));

/** A neutral "G" mark (not Google's logo file). */
export function GoogleMark() {
  return (
    <span className="g-mark" aria-hidden>
      G
    </span>
  );
}

/** The text for a Google refusal (/login?error=<code>); an unknown code (or "__proto__") gets the generic Google text. */
export function googleErrorText(code: string | null): string | null {
  if (!code) return null;
  const texts: Record<string, string> = messages().googleErrors;
  return Object.hasOwn(texts, code) ? texts[code]! : messages().googleErrors['google-hata'];
}

/**
 * How long the desktop app waits for the browser: the life of the state the
 * shell issued (STATE_TTL_MS in desktop/src/handoff.js). After it a late
 * hand-back is refused anyway, so the page says the wait ran out.
 */
export const GOOGLE_WAIT_MS = 5 * 60 * 1000;

/**
 * "Continue with Google". In the desktop app Google sign-in runs in the
 * system browser (Google refuses embedded windows): the shell opens it and
 * the page says to continue there, with Tekrar dene (open the browser again:
 * the shell supersedes the earlier attempt) and Vazgeç. The wait ends when the
 * shell loads the app (or the sign-in page with the browser's refusal), when
 * the user cancels, or after GOOGLE_WAIT_MS with a message. Vazgeç, the
 * timeout and leaving the page while it waits (a password sign-in, another
 * route) give the attempt up in the shell too (googleCancel, where the shell
 * has it), so its browser tab can no longer sign the app in. Anywhere else it
 * is a plain link.
 */
export function GoogleButton({ next }: { next: string }) {
  const m = useT();
  // 'browser' once the shell says it opened the browser; 'failed' when it could not; 'timeout' when the wait ran out.
  const [handoff, setHandoff] = useState<'idle' | 'browser' | 'failed' | 'timeout'>('idle');
  // Bumped by every open, so each wait has its own full time.
  const [attempt, setAttempt] = useState(0);
  const desktop = typeof window === 'undefined' ? undefined : window.ernationDesktop;

  const giveUp = () => void Promise.resolve(desktop?.googleCancel?.()).catch(() => undefined);

  // Leaving the page mid-wait (a password sign-in, another route) gives the attempt up as well.
  const waiting = useRef(false);
  useEffect(() => {
    waiting.current = handoff === 'browser';
  }, [handoff]);
  useEffect(
    () => () => {
      if (waiting.current) giveUp();
    },
    [],
  );

  useEffect(() => {
    if (handoff !== 'browser') return;
    const t = setTimeout(() => {
      giveUp();
      setHandoff('timeout');
    }, GOOGLE_WAIT_MS);
    return () => clearTimeout(t);
  }, [handoff, attempt]);

  const open = () => {
    setHandoff('idle');
    Promise.resolve(desktop?.googleSignIn?.())
      .then((opened) => {
        setAttempt((n) => n + 1);
        setHandoff(opened === true ? 'browser' : 'failed');
      })
      .catch(() => setHandoff('failed'));
  };

  return (
    <>
      <a
        className="secondary-button wide"
        href={api.googleStart(next)}
        onClick={
          desktop?.googleSignIn
            ? (e) => {
                e.preventDefault();
                open();
              }
            : undefined
        }
      >
        <GoogleMark /> {m.login.google}
      </a>
      {handoff === 'browser' && (
        <p className="auth-note" role="status">
          {m.login.googleInBrowser}
        </p>
      )}
      {handoff === 'failed' && (
        <p className="form-error auth-wait-error" role="alert">
          {m.unexpected}
        </p>
      )}
      {handoff === 'timeout' && (
        <p className="form-error auth-wait-error" role="alert">
          {m.login.googleTimeout}
        </p>
      )}
      {handoff !== 'idle' && (
        <div className="auth-wait-actions">
          <button type="button" className="auth-link" onClick={open}>
            {m.login.googleRetry}
          </button>
          {handoff === 'browser' && (
            <button
              type="button"
              className="auth-link"
              onClick={() => {
                giveUp();
                setHandoff('idle');
              }}
            >
              {m.login.googleCancel}
            </button>
          )}
        </div>
      )}
    </>
  );
}

/** Footer links to the static privacy and terms pages (web/public). */
export function LegalLinks() {
  const m = useT();
  return (
    <p className="auth-legal">
      <a className="auth-link" href="/gizlilik">
        {m.login.privacy}
      </a>
      <a className="auth-link" href="/kosullar">
        {m.login.terms}
      </a>
    </p>
  );
}
