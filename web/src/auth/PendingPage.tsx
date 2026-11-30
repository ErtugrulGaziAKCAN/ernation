import { useEffect, useRef } from 'react';
import { useT } from '../i18n';
import { AuthCard } from './AuthCard';

// The waiting screen of an account that signed up and is not approved yet:
// the only thing the server answers it is /auth/me and logout. It re-reads
// /auth/me by hand ("Yeniden dene") and every 30 s while the tab is visible.

const POLL_MS = 30_000;

export function PendingPage({ onRetry, onLogout }: { onRetry: () => void; onLogout: () => void }) {
  const m = useT();
  // The latest onRetry, so a new function each render does not restart the 30 s timer.
  const retry = useRef(onRetry);
  retry.current = onRetry;
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') retry.current();
    }, POLL_MS);
    return () => clearInterval(id);
  }, []);
  return (
    <AuthCard title={m.pending.title} subtitle={m.pending.text}>
      <div className="auth-form">
        <button type="button" className="primary-button wide" onClick={onRetry}>
          {m.pending.retry}
        </button>
        <button type="button" className="secondary-button wide" onClick={onLogout}>
          {m.pending.logout}
        </button>
      </div>
    </AuthCard>
  );
}
