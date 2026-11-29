import { deriveClientKey } from '@ernation/shared';
import { useState, type FormEvent } from 'react';
import { api, type User } from '../api';
import { messages, useT } from '../i18n';
import { navigate } from '../router';
import { AuthCard, GoogleMark, LegalLinks, nextPaint } from './AuthCard';

// Sign in with email + password. The password never leaves the browser: it is
// stretched with PBKDF2 (600k rounds, the user's salt from /auth/salt) and only
// that key goes to /auth/login. Google refusals arrive as /login?error=<code>.

export function LoginPage({ error, next, onSignedIn }: { error: string | null; next: string; onSignedIn: (u: User) => void }) {
  const m = useT();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(() => googleMessage(error));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!email.trim() || !password) {
      setMessage(m.login.missing);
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
      setMessage((err as Error).message || m.unexpected);
      setBusy(false);
    }
  };

  return (
    <AuthCard title={m.login.title} subtitle={m.login.subtitle}>
      <a className="secondary-button wide" href={api.googleStart(next)}>
        <GoogleMark /> {m.login.google}
      </a>
      <div className="auth-or">{m.login.or}</div>
      <form className="auth-form" onSubmit={submit} noValidate>
        <label className="field">
          <span className="field-label">{m.login.email}</span>
          <input
            className="text-input"
            type="email"
            autoComplete="username"
            placeholder={m.login.emailPlaceholder}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={busy}
            autoFocus
          />
        </label>
        <label className="field">
          <span className="field-label">{m.login.password}</span>
          <input
            className="text-input"
            type="password"
            autoComplete="current-password"
            placeholder={m.login.passwordPlaceholder}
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
          {busy ? m.login.busy : m.login.submit}
        </button>
      </form>
      <p className="auth-note">
        {m.login.noAccount}{' '}
        <a
          className="auth-link"
          href="/signup"
          onClick={(e) => {
            e.preventDefault();
            navigate('/signup');
          }}
        >
          {m.login.createAccount}
        </a>
      </p>
      <LegalLinks />
    </AuthCard>
  );
}

/** The text for a /login?error=<code>; an unknown code (or "__proto__") gets the generic Google message. */
function googleMessage(code: string | null): string | null {
  if (!code) return null;
  const texts: Record<string, string> = messages().googleErrors;
  return Object.hasOwn(texts, code) ? texts[code]! : messages().googleErrors['google-hata'];
}
