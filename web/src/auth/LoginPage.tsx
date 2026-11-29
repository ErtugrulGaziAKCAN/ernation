import { deriveClientKey } from '@ernation/shared';
import { useState, type FormEvent } from 'react';
import { api, type User } from '../api';
import { tr } from '../i18n/tr';
import { AuthCard, nextPaint } from './AuthCard';

// Sign in with email + password. The password never leaves the browser: it is
// stretched with PBKDF2 (600k rounds, the user's salt from /auth/salt) and only
// that key goes to /auth/login. Google refusals arrive as /login?error=<code>.

export function LoginPage({ error, next, onSignedIn }: { error: string | null; next: string; onSignedIn: (u: User) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(() => googleMessage(error));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!email.trim() || !password) {
      setMessage(tr.login.missing);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await nextPaint();
      const salt = await api.salt(email.trim());
      const key = await deriveClientKey(password, salt);
      onSignedIn(await api.login(email.trim(), key));
    } catch (err) {
      setMessage((err as Error).message || tr.unexpected);
      setBusy(false);
    }
  };

  return (
    <AuthCard title={tr.login.title} subtitle={tr.login.subtitle}>
      <a className="secondary-button wide" href={api.googleStart(next)}>
        <GoogleMark /> {tr.login.google}
      </a>
      <div className="auth-or">{tr.login.or}</div>
      <form className="auth-form" onSubmit={submit} noValidate>
        <label className="field">
          <span className="field-label">{tr.login.email}</span>
          <input
            className="text-input"
            type="email"
            autoComplete="username"
            placeholder={tr.login.emailPlaceholder}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={busy}
            autoFocus
          />
        </label>
        <label className="field">
          <span className="field-label">{tr.login.password}</span>
          <input
            className="text-input"
            type="password"
            autoComplete="current-password"
            placeholder={tr.login.passwordPlaceholder}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
          />
        </label>
        {message && (
          <p className="form-error" role="alert">
            {message}
          </p>
        )}
        <button type="submit" className="primary-button wide" disabled={busy} aria-busy={busy}>
          {busy ? tr.login.busy : tr.login.submit}
        </button>
      </form>
      <p className="auth-note">{tr.login.inviteOnly}</p>
    </AuthCard>
  );
}

/** The Turkish text for a /login?error=<code>; an unknown code (or "__proto__") gets the generic Google message. */
function googleMessage(code: string | null): string | null {
  if (!code) return null;
  return Object.hasOwn(tr.googleErrors, code) ? tr.googleErrors[code]! : tr.googleErrors['google-hata']!;
}

/** A neutral "G" mark (not Google's logo file). */
function GoogleMark() {
  return (
    <span className="g-mark" aria-hidden>
      G
    </span>
  );
}
