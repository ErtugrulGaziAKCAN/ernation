import { CAPABILITIES, type Capability } from '@ernation/shared';
import { Bot, KeyRound, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { api, type AccessToken, type ConnectedApp } from '../api';
import { formatDate, useT, type Messages } from '../i18n';
import { toast } from '../ui/toast';
import { CopyField } from './CopyField';
import { SettingsHeading } from './SettingsParts';

// Bağlantılar → Erişim anahtarları: create a token (shown once, with copy),
// list the active ones with created / last used, revoke one at once. The
// server keeps only the token's SHA-256 (global constraint).
// Bağlantılar → Bağlı uygulamalar: apps connected through the AI connector's
// OAuth flow (Task 17); removing one ends its access at once.
// A new token's capabilities (Plan 7 Task 1) follow Notion's internal-integration form: content
// (read, update, insert), comments (read, insert) and user information (none / without email /
// with email); every one is on by default.

const date = (ms: number) => formatDate(ms, { dateStyle: 'medium', timeStyle: 'short' });

type Toggle = 'read_content' | 'update_content' | 'insert_content' | 'read_comments' | 'insert_comments';
type UserInfo = 'none' | 'no_email' | 'with_email';
const GROUPS: { key: 'content' | 'comments'; caps: Toggle[] }[] = [
  { key: 'content', caps: ['read_content', 'update_content', 'insert_content'] },
  { key: 'comments', caps: ['read_comments', 'insert_comments'] },
];
const USER_INFO: UserInfo[] = ['none', 'no_email', 'with_email'];
const ALL_TOGGLES: Toggle[] = GROUPS.flatMap((g) => g.caps);

/** The capability list the form sends, in Notion's order. */
function chosen(toggles: ReadonlySet<Toggle>, user: UserInfo): Capability[] {
  const set = new Set<Capability>(toggles);
  if (user !== 'none') set.add('read_user_info');
  if (user === 'with_email') set.add('read_user_email');
  return CAPABILITIES.filter((c) => set.has(c));
}

/** A short line for a token's capabilities: all, read-only, or the names it holds. */
function capabilitySummary(caps: readonly Capability[], s: Messages['settings']): string {
  if (CAPABILITIES.every((c) => caps.includes(c))) return s.capabilitiesAll;
  if (caps.length === 1 && caps[0] === 'read_content') return s.capabilitiesReadOnly;
  const names: string[] = ALL_TOGGLES.filter((c) => caps.includes(c)).map((c) => s.capabilityNames[c]);
  if (caps.includes('read_user_email')) names.push(s.capabilitiesUserEmail);
  else if (caps.includes('read_user_info')) names.push(s.capabilitiesUserInfo);
  return names.join(', ');
}

export function Tokens() {
  const m = useT();
  const [list, setList] = useState<AccessToken[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ id: string; token: string } | null>(null);
  const [toggles, setToggles] = useState<ReadonlySet<Toggle>>(() => new Set(ALL_TOGGLES));
  const [userInfo, setUserInfo] = useState<UserInfo>('with_email');
  const caps = chosen(toggles, userInfo);
  const radioName = useId();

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
    if (!label.trim() || caps.length === 0 || busy) return;
    setBusy(true);
    try {
      const r = await api.createToken(label.trim(), caps);
      setFresh(r);
      setLabel('');
      setToggles(new Set(ALL_TOGGLES));
      setUserInfo('with_email');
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
      <form className="settings-token-form" onSubmit={create}>
        <div className="settings-inline-form">
          <label className="field settings-grow">
            <span className="field-label">{m.settings.tokenLabel}</span>
            <input className="text-input" value={label} maxLength={60} placeholder={m.settings.tokenLabelPlaceholder} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <button type="submit" className="primary-button small" disabled={!label.trim() || caps.length === 0 || busy}>
            {m.settings.createToken}
          </button>
        </div>
        <fieldset className="token-caps" data-testid="token-capabilities">
          <legend className="field-label">{m.settings.capabilities}</legend>
          <p className="settings-row-hint">{m.settings.capabilitiesHint}</p>
          {GROUPS.map((g) => (
            <div key={g.key} className="token-caps-group" role="group" aria-label={m.settings.capabilityGroups[g.key]}>
              <span className="token-caps-title">{m.settings.capabilityGroups[g.key]}</span>
              {g.caps.map((c) => (
                <label key={c} className="token-caps-option">
                  <input
                    type="checkbox"
                    checked={toggles.has(c)}
                    onChange={(e) => {
                      const next = new Set(toggles);
                      if (e.target.checked) next.add(c);
                      else next.delete(c);
                      setToggles(next);
                    }}
                  />
                  {m.settings.capabilityNames[c]}
                </label>
              ))}
            </div>
          ))}
          <div className="token-caps-group" role="radiogroup" aria-label={m.settings.capabilityGroups.users}>
            <span className="token-caps-title">{m.settings.capabilityGroups.users}</span>
            {USER_INFO.map((u) => (
              <label key={u} className="token-caps-option">
                <input type="radio" name={radioName} value={u} checked={userInfo === u} onChange={() => setUserInfo(u)} />
                {m.settings.userInfo[u]}
              </label>
            ))}
          </div>
          {caps.length === 0 && <p className="form-error">{m.settings.capabilitiesNone}</p>}
        </fieldset>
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
                <span className="settings-list-detail" data-testid="token-caps">
                  {capabilitySummary(t.capabilities, m.settings)}
                </span>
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
