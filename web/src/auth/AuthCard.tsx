import type { ReactNode } from 'react';
import { useT } from '../i18n';

// The centred column of the sign-in and join pages.

export function AuthCard({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  const m = useT();
  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-mark" aria-hidden>
          {[...m.appName][0]}
        </div>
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
