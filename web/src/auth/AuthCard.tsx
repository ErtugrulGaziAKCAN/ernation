import { useState, type ReactNode } from 'react';
import { api } from '../api';
import { useT } from '../i18n';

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

/**
 * "Continue with Google". In the desktop app Google sign-in runs in the
 * system browser (Google refuses embedded windows): the shell opens it and
 * the page says to continue there (or that it went wrong, when the shell
 * answers anything but true). Anywhere else it is a plain link.
 */
export function GoogleButton({ next }: { next: string }) {
  const m = useT();
  // 'browser' once the shell says it opened the browser; 'failed' when it could not.
  const [handoff, setHandoff] = useState<'idle' | 'browser' | 'failed'>('idle');
  const desktop = typeof window === 'undefined' ? undefined : window.ernationDesktop;
  return (
    <>
      <a
        className="secondary-button wide"
        href={api.googleStart(next)}
        onClick={
          desktop?.googleSignIn
            ? (e) => {
                e.preventDefault();
                setHandoff('idle');
                Promise.resolve(desktop.googleSignIn?.())
                  .then((opened) => setHandoff(opened === true ? 'browser' : 'failed'))
                  .catch(() => setHandoff('failed'));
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
        <p className="form-error" role="alert">
          {m.unexpected}
        </p>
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
