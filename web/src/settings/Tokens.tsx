import { KeyRound, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type AccessToken } from '../api';
import { tr } from '../i18n/tr';
import { toast } from '../ui/toast';
import { CopyField } from './CopyField';
import { SettingsHeading } from './SettingsParts';

// Bağlantılar → Erişim anahtarları: create a token (shown once, with copy),
// list the active ones with created / last used, revoke one at once. The
// server keeps only the token's SHA-256 (global constraint).

const date = (ms: number) => new Intl.DateTimeFormat('tr', { dateStyle: 'medium', timeStyle: 'short' }).format(ms);

export function Tokens() {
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
      toast(tr.settings.tokenRevoked);
    } catch (err) {
      toast((err as Error).message);
    }
    await load();
  };

  return (
    <div className="settings-page" data-testid="settings-tokens">
      <SettingsHeading>{tr.settings.tokens}</SettingsHeading>
      <p className="settings-row-hint">{tr.settings.tokensHint}</p>
      <form className="settings-inline-form" onSubmit={create}>
        <label className="field settings-grow">
          <span className="field-label">{tr.settings.tokenLabel}</span>
          <input className="text-input" value={label} maxLength={60} placeholder={tr.settings.tokenLabelPlaceholder} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <button type="submit" className="primary-button small" disabled={!label.trim() || busy}>
          {tr.settings.createToken}
        </button>
      </form>
      {fresh && (
        <CopyField label={tr.settings.tokenCreated} value={fresh.token} copyLabel={tr.settings.copyToken} copied={tr.settings.tokenCopied} note={tr.settings.tokenOnce} testId="new-token" />
      )}
      {error && <p className="form-error">{error}</p>}
      {list && list.length === 0 && <p className="settings-empty">{tr.settings.noTokens}</p>}
      {list && list.length > 0 && (
        <div className="settings-list" role="list" aria-label={tr.settings.tokens}>
          {list.map((t) => (
            <div key={t.id} className="settings-list-row" role="listitem" data-testid="token-row" data-label={t.label}>
              <span className="settings-list-icon">
                <KeyRound size={16} />
              </span>
              <span className="settings-list-text">
                <span className="settings-list-name">{t.label}</span>
                <span className="settings-list-detail">
                  {tr.settings.created(date(t.created_at))} · {t.last_used_at ? tr.settings.lastUsed(date(t.last_used_at)) : tr.settings.neverUsed}
                </span>
              </span>
              <button type="button" className="secondary-button small danger" aria-label={tr.settings.revokeToken(t.label)} onClick={() => void revoke(t)}>
                <Trash2 size={14} />
                {tr.settings.revoke}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
