import { deriveClientKey, newSalt } from '@ernation/shared';
import { useEffect, useState, type FormEvent } from 'react';
import { api, type User } from '../api';
import { useT } from '../i18n';
import { AuthCard, nextPaint } from './AuthCard';

// Accept an invite (/join#<token>): name + a new password. The token is read
// from the fragment (never sent to the server in a URL) and removed from the
// address bar. A fresh salt is made here; only the derived key is sent.

const MIN_PASSWORD = 8;

function readToken(): string | null {
  const t = location.hash.slice(1);
  return /^[A-Za-z0-9_-]{20,200}$/.test(t) ? t : null;
}

export function JoinPage({ onJoined }: { onJoined: (u: User) => void }) {
  const m = useT();
  const [token] = useState(readToken);
  // Out of the address bar (and history) once read.
  useEffect(() => {
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  }, []);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(token ? null : m.join.noToken);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !token) return;
    if (!name.trim()) return setMessage(m.join.nameMissing);
    if (password.length < MIN_PASSWORD) return setMessage(m.join.tooShort);
    if (password !== confirm) return setMessage(m.join.mismatch);
    setBusy(true);
    setMessage(null);
    try {
      await nextPaint();
      const salt = newSalt();
      const key = await deriveClientKey(password, salt);
      onJoined(await api.join(token, name.trim(), key, salt));
    } catch (err) {
      setMessage((err as Error).message || m.unexpected);
      setBusy(false);
    }
  };

  return (
    <AuthCard title={m.join.title} subtitle={m.join.subtitle}>
      <form className="auth-form" onSubmit={submit} noValidate>
        <label className="field">
          <span className="field-label">{m.join.name}</span>
          <input
            className="text-input"
            autoComplete="name"
            placeholder={m.join.namePlaceholder}
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={busy || !token}
            autoFocus
          />
        </label>
        <label className="field">
          <span className="field-label">{m.join.password}</span>
          <input
            className="text-input"
            type="password"
            autoComplete="new-password"
            placeholder={m.join.passwordPlaceholder}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy || !token}
          />
        </label>
        <label className="field">
          <span className="field-label">{m.join.confirm}</span>
          <input
            className="text-input"
            type="password"
            autoComplete="new-password"
            placeholder={m.join.confirmPlaceholder}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            disabled={busy || !token}
          />
        </label>
        {message && (
          <p className="form-error" role="alert">
            {message}
          </p>
        )}
        <button type="submit" className="primary-button wide" disabled={busy || !token} aria-busy={busy}>
          {busy ? m.join.busy : m.join.submit}
        </button>
      </form>
    </AuthCard>
  );
}
