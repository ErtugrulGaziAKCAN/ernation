import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { useT } from '../i18n';
import { navigate } from '../router';
import { AuthCard, GoogleButton, googleErrorText, LegalLinks, nextPaint } from './AuthCard';

// Create an account (/signup): Google, or name + email + a password. The
// password never leaves the browser (api.signup stretches it like the invite
// join does). The account waits for the owner's approval. An invited address
// is applied only through Google or the invite link: a password sign-up for it
// answers invite_use_link, shown here like every error (its text in the
// user's language). A closed workspace answers signup_closed. A Google
// refusal sent here as /signup?error=<code> shows like the sign-in page's.

const MIN_PASSWORD = 8;

export function SignupPage({ error, onSignedUp }: { error: string | null; onSignedUp: () => void }) {
  const m = useT();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(() => googleErrorText(error));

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
      <GoogleButton next="/" />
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
