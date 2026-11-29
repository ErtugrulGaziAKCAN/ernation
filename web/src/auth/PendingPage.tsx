import { useEffect } from 'react';
import { useT } from '../i18n';
import { AuthCard } from './AuthCard';

// The waiting screen of an account that signed up and is not approved yet:
// the only thing the server answers it is /auth/me and logout. It re-reads
// /auth/me by hand ("Yeniden dene") and every 30 s while the tab is visible.

const POLL_MS = 30_000;

export function PendingPage({ onRetry, onLogout }: { onRetry: () => void; onLogout: () => void }) {
  const m = useT();
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') onRetry();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [onRetry]);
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
