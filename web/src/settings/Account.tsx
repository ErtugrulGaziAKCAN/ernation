import { deriveClientKey, newSalt } from '@ernation/shared';
import { useState, type FormEvent } from 'react';
import { api, type User } from '../api';
import { nextPaint } from '../auth/AuthCard';
import { tr } from '../i18n/tr';
import { reloadMe, updateMe } from '../me';
import { EmojiPicker } from '../page/EmojiPicker';
import { navigate } from '../router';
import { resetTree } from '../shell/tree-store';
import { Avatar } from '../ui/Avatar';
import { Modal } from '../ui/Modal';
import { toast } from '../ui/toast';
import { SettingRow, SettingsHeading } from './SettingsParts';
import { closeSettings } from './settings-ui';
import { passwordProblem } from './settings-model';

// Hesabım: preferred name (saved on blur / Enter), profile emoji (initials
// without one; photos wait for the Files DO), e-mail, password (set, change,
// or remove while a Google account is linked: the key is derived here, never
// the password itself) and "Tüm cihazlardan çıkış".

export function Account({ user }: { user: User }) {
  const [name, setName] = useState(user.name);
  const [picker, setPicker] = useState<HTMLElement | null>(null);
  const [dialog, setDialog] = useState<'password' | 'remove' | 'logout' | null>(null);

  const saveName = async () => {
    const next = name.trim();
    if (!next || next === user.name) return setName(user.name);
    try {
      const saved = await api.patchUser(user.id, { name: next });
      updateMe({ name: saved.name });
      setName(saved.name);
      toast(tr.settings.nameSaved);
    } catch (e) {
      toast((e as Error).message);
      setName(user.name);
    }
  };
  const saveAvatar = async (avatar: string | null) => {
    try {
      const saved = await api.patchUser(user.id, { avatar });
      updateMe({ avatar: saved.avatar ?? null });
      toast(tr.settings.photoSaved);
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <div className="settings-page" data-testid="settings-account">
      <SettingsHeading>{tr.settings.profile}</SettingsHeading>
      <div className="settings-profile">
        <button
          type="button"
          className="settings-avatar-button"
          aria-label={tr.settings.changePhoto}
          title={tr.settings.photoHint}
          onClick={(e) => setPicker(picker ? null : e.currentTarget)}
        >
          <Avatar id={user.id} name={user.name} emoji={user.avatar} large />
        </button>
        <label className="field settings-name-field">
          <span className="field-label">{tr.settings.preferredName}</span>
          <input
            className="text-input"
            value={name}
            maxLength={100}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => void saveName()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
            }}
          />
        </label>
      </div>
      <p className="settings-row-hint">{tr.settings.photoHint}</p>
      {picker && <EmojiPicker anchor={picker} hasIcon={!!user.avatar} onClose={() => setPicker(null)} onPick={(e) => void saveAvatar(e)} />}

      <SettingsHeading>{tr.settings.security}</SettingsHeading>
      <SettingRow label={tr.settings.email} hint={user.email}>
        <span />
      </SettingRow>
      <SettingRow label={tr.settings.password} hint={user.has_password === false ? tr.settings.noPasswordHint : tr.settings.passwordHint}>
        <button type="button" className="secondary-button small" onClick={() => setDialog('password')}>
          {user.has_password === false ? tr.settings.setPassword : tr.settings.changePassword}
        </button>
      </SettingRow>
      {user.has_password !== false && user.has_google && (
        <SettingRow label={tr.settings.removePassword} hint={tr.settings.removePasswordHint}>
          <button type="button" className="secondary-button small" onClick={() => setDialog('remove')}>
            {tr.settings.removePassword}
          </button>
        </SettingRow>
      )}
      <SettingRow label={tr.settings.logoutAll} hint={tr.settings.logoutAllHint}>
        <button type="button" className="secondary-button small danger" onClick={() => setDialog('logout')}>
          {tr.settings.logoutAll}
        </button>
      </SettingRow>

      {dialog === 'password' && <PasswordDialog user={user} onClose={() => setDialog(null)} />}
      {dialog === 'remove' && <RemovePasswordDialog user={user} onClose={() => setDialog(null)} />}
      {dialog === 'logout' && <LogoutAllDialog onClose={() => setDialog(null)} />}
    </div>
  );
}

function PasswordDialog({ user, onClose }: { user: User; onClose: () => void }) {
  const hasPassword = user.has_password !== false;
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const problem = passwordProblem(next, confirm, hasPassword ? current : null);
    if (problem) return setMessage(tr.settings.passwordProblems[problem]);
    setBusy(true);
    setMessage(null);
    try {
      await nextPaint();
      // The current key needs the stored salt; the new one gets a fresh salt.
      const currentKey = hasPassword ? await deriveClientKey(current, await api.salt(user.email)) : undefined;
      const salt = newSalt();
      const key = await deriveClientKey(next, salt);
      await api.changePassword({ ...(currentKey ? { current_key: currentKey } : {}), key, salt });
      toast(tr.settings.passwordSaved);
      reloadMe();
      onClose();
    } catch (err) {
      setMessage((err as Error).message || tr.unexpected);
      setBusy(false);
    }
  };

  const title = hasPassword ? tr.settings.changePassword : tr.settings.setPassword;
  return (
    <Modal label={title} onClose={onClose} className="narrow">
      <form className="modal-body settings-form" onSubmit={submit} noValidate>
        {/* A hidden user name lets password managers file the new password under the right account. */}
        <input type="email" autoComplete="username" value={user.email} readOnly hidden />
        {hasPassword && (
          <label className="field">
            <span className="field-label">{tr.settings.currentPassword}</span>
            <input className="text-input" type="password" autoComplete="current-password" value={current} disabled={busy} onChange={(e) => setCurrent(e.target.value)} />
          </label>
        )}
        <label className="field">
          <span className="field-label">{tr.settings.newPassword}</span>
          <input className="text-input" type="password" autoComplete="new-password" placeholder={tr.join.passwordPlaceholder} value={next} disabled={busy} onChange={(e) => setNext(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">{tr.settings.confirmPassword}</span>
          <input className="text-input" type="password" autoComplete="new-password" value={confirm} disabled={busy} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        {message && (
          <p className="form-error" role="alert">
            {message}
          </p>
        )}
        <div className="settings-form-actions">
          <button type="button" className="secondary-button small" onClick={onClose} disabled={busy}>
            {tr.settings.cancel}
          </button>
          <button type="submit" className="primary-button small" disabled={busy} aria-busy={busy}>
            {busy ? tr.settings.passwordBusy : title}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Remove the password (only with a linked Google account; the server checks it too). */
function RemovePasswordDialog({ user, onClose }: { user: User; onClose: () => void }) {
  const [current, setCurrent] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !current) return;
    setBusy(true);
    setMessage(null);
    try {
      await nextPaint();
      await api.removePassword(await deriveClientKey(current, await api.salt(user.email)));
      toast(tr.settings.passwordRemoved);
      updateMe({ has_password: false });
      onClose();
    } catch (err) {
      setMessage((err as Error).message || tr.unexpected);
      setBusy(false);
    }
  };
  return (
    <Modal label={tr.settings.removePasswordConfirm} onClose={onClose} className="narrow">
      <form className="modal-body settings-form" onSubmit={submit} noValidate>
        <p className="settings-row-hint">{tr.settings.removePasswordText}</p>
        <input type="email" autoComplete="username" value={user.email} readOnly hidden />
        <label className="field">
          <span className="field-label">{tr.settings.currentPassword}</span>
          <input className="text-input" type="password" autoComplete="current-password" value={current} disabled={busy} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        {message && (
          <p className="form-error" role="alert">
            {message}
          </p>
        )}
        <div className="settings-form-actions">
          <button type="button" className="secondary-button small" onClick={onClose} disabled={busy}>
            {tr.settings.cancel}
          </button>
          <button type="submit" className="primary-button small danger-fill" disabled={busy || !current}>
            {tr.settings.removePassword}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function LogoutAllDialog({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await api.logoutAll();
    } catch (e) {
      toast((e as Error).message);
      setBusy(false);
      return;
    }
    closeSettings();
    resetTree();
    window.dispatchEvent(new Event('ern:signed-out'));
    navigate('/login', { replace: true });
  };
  return (
    <Modal label={tr.settings.logoutAllConfirm} onClose={onClose} className="narrow">
      <div className="modal-body">
        <p className="settings-row-hint">{tr.settings.logoutAllHint}</p>
        <div className="settings-form-actions">
          <button type="button" className="secondary-button small" onClick={onClose} disabled={busy}>
            {tr.settings.cancel}
          </button>
          <button type="button" className="primary-button small danger-fill" onClick={() => void run()} disabled={busy}>
            {tr.settings.logoutAllButton}
          </button>
        </div>
      </div>
    </Modal>
  );
}
