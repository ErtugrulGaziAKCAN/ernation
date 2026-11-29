import { Bot, KeyRound, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type AccessToken, type ConnectedApp } from '../api';
import { formatDate, useT } from '../i18n';
import { toast } from '../ui/toast';
import { CopyField } from './CopyField';
import { SettingsHeading } from './SettingsParts';

// Bağlantılar → Erişim anahtarları: create a token (shown once, with copy),
// list the active ones with created / last used, revoke one at once. The
// server keeps only the token's SHA-256 (global constraint).
// Bağlantılar → Bağlı uygulamalar: apps connected through the AI connector's
// OAuth flow (Task 17); removing one ends its access at once.

const date = (ms: number) => formatDate(ms, { dateStyle: 'medium', timeStyle: 'short' });

export function Tokens() {
  const m = useT();
  const [list, setList] = useState<AccessToken[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ id: string; token: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await api.tokens());
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!label.trim() || busy) return;
    setBusy(true);
    try {
      const r = await api.createToken(label.trim());
      setFresh(r);
      setLabel('');
      await load();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (t: AccessToken) => {
    try {
      await api.revokeToken(t.id);
      if (fresh?.id === t.id) setFresh(null);
      toast(m.settings.tokenRevoked);
    } catch (err) {
      toast((err as Error).message);
    }
    await load();
  };

  return (
    <div className="settings-page" data-testid="settings-tokens">
      <SettingsHeading>{m.settings.tokens}</SettingsHeading>
      <p className="settings-row-hint">{m.settings.tokensHint}</p>
      <form className="settings-inline-form" onSubmit={create}>
        <label className="field settings-grow">
          <span className="field-label">{m.settings.tokenLabel}</span>
          <input className="text-input" value={label} maxLength={60} placeholder={m.settings.tokenLabelPlaceholder} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <button type="submit" className="primary-button small" disabled={!label.trim() || busy}>
          {m.settings.createToken}
        </button>
      </form>
      {fresh && (
        <CopyField label={m.settings.tokenCreated} value={fresh.token} copyLabel={m.settings.copyToken} copied={m.settings.tokenCopied} note={m.settings.tokenOnce} testId="new-token" />
      )}
      {error && <p className="form-error">{error}</p>}
      {list && list.length === 0 && <p className="settings-empty">{m.settings.noTokens}</p>}
      {list && list.length > 0 && (
        <div className="settings-list" role="list" aria-label={m.settings.tokens}>
          {list.map((t) => (
            <div key={t.id} className="settings-list-row" role="listitem" data-testid="token-row" data-label={t.label}>
              <span className="settings-list-icon">
                <KeyRound size={16} />
              </span>
              <span className="settings-list-text">
                <span className="settings-list-name">{t.label}</span>
                <span className="settings-list-detail">
                  {m.settings.created(date(t.created_at))} · {t.last_used_at ? m.settings.lastUsed(date(t.last_used_at)) : m.settings.neverUsed}
                </span>
              </span>
              <button type="button" className="secondary-button small danger" aria-label={m.settings.revokeToken(t.label)} onClick={() => void revoke(t)}>
                <Trash2 size={14} />
                {m.settings.revoke}
              </button>
            </div>
          ))}
        </div>
      )}
      <ConnectedApps />
    </div>
  );
}

function ConnectedApps() {
  const m = useT();
  const [list, setList] = useState<ConnectedApp[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setList(await api.connections());
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const remove = async (app: ConnectedApp) => {
    try {
      await api.revokeConnection(app.id);
      toast(m.settings.appRemoved);
    } catch (err) {
      toast((err as Error).message);
    }
    await load();
  };
  return (
    <>
      <SettingsHeading>{m.settings.connectedApps}</SettingsHeading>
      <p className="settings-row-hint">{m.settings.connectedAppsHint}</p>
      {error && <p className="form-error">{error}</p>}
      {list && list.length === 0 && <p className="settings-empty">{m.settings.noConnectedApps}</p>}
      {list && list.length > 0 && (
        <div className="settings-list" role="list" aria-label={m.settings.connectedApps} data-testid="connected-apps">
          {list.map((a) => (
            <div key={a.id} className="settings-list-row" role="listitem" data-testid="connected-app-row" data-name={a.name}>
              <span className="settings-list-icon">
                <Bot size={16} />
              </span>
              <span className="settings-list-text">
                <span className="settings-list-name">{a.name}</span>
                <span className="settings-list-detail">
                  {m.settings.created(date(a.created_at))} · {a.last_used_at ? m.settings.lastUsed(date(a.last_used_at)) : m.settings.neverUsed}
                </span>
              </span>
              <button type="button" className="secondary-button small danger" aria-label={m.settings.removeApp(a.name)} onClick={() => void remove(a)}>
                <Trash2 size={14} />
                {m.settings.remove}
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
