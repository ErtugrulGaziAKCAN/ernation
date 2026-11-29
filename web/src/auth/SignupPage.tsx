import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { useT } from '../i18n';
import { navigate } from '../router';
import { AuthCard, GoogleMark, LegalLinks, nextPaint } from './AuthCard';

// Create an account (/signup): Google, or name + email + a password. The
// password never leaves the browser (api.signup stretches it like the invite
// join does). The account waits for the owner's approval, unless a live invite
// for the address was applied. A closed workspace answers signup_closed.

const MIN_PASSWORD = 8;

export function SignupPage({ onSignedUp }: { onSignedUp: () => void }) {
  const m = useT();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) return setMessage(m.signup.nameMissing);
    if (!email.trim()) return setMessage(m.signup.emailMissing);
    if (password.length < MIN_PASSWORD) return setMessage(m.signup.tooShort);
    setBusy(true);
    setMessage(null);
    try {
      await nextPaint();
      await api.signup(email.trim(), name.trim(), password);
      onSignedUp();
    } catch (err) {
      setMessage((err as Error).message || m.unexpected);
      setBusy(false);
    }
  };

  return (
    <AuthCard title={m.signup.title} subtitle={m.signup.subtitle}>
      <a className="secondary-button wide" href={api.googleStart('/')}>
        <GoogleMark /> {m.login.google}
      </a>
      <div className="auth-or">{m.login.or}</div>
      <form className="auth-form" onSubmit={submit} noValidate>
        <label className="field">
          <span className="field-label">{m.signup.name}</span>
          <input className="text-input" autoComplete="name" placeholder={m.signup.namePlaceholder} value={name} onChange={(e) => setName(e.target.value)} disabled={busy} autoFocus />
        </label>
        <label className="field">
          <span className="field-label">{m.signup.email}</span>
          <input className="text-input" type="email" autoComplete="username" placeholder={m.signup.emailPlaceholder} value={email} onChange={(e) => setEmail(e.target.value)} disabled={busy} />
        </label>
        <label className="field">
          <span className="field-label">{m.signup.password}</span>
          <input className="text-input" type="password" autoComplete="new-password" placeholder={m.signup.passwordPlaceholder} value={password} onChange={(e) => setPassword(e.target.value)} disabled={busy} />
        </label>
        {message && (
          <p className="form-error" role="alert">
            {message}
          </p>
        )}
        <button type="submit" className="primary-button wide" disabled={busy} aria-busy={busy}>
          {busy ? m.signup.busy : m.signup.submit}
        </button>
      </form>
      <p className="auth-note">
        {m.signup.haveAccount}{' '}
        <a
          className="auth-link"
          href="/login"
          onClick={(e) => {
            e.preventDefault();
            navigate('/login');
          }}
        >
          {m.signup.login}
        </a>
      </p>
      <LegalLinks />
    </AuthCard>
  );
}
