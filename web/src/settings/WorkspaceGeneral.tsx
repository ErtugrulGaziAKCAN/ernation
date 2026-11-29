import { useId, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useT } from '../i18n';
import { refreshTree, useTree } from '../shell/tree-store';
import { toast } from '../ui/toast';
import { SettingRow, SettingsHeading, Switch } from './SettingsParts';
import { workspaceLabel } from './settings-model';

// Çalışma alanı > Genel (the owner only, R20): the workspace's name and icon
// (meta, PATCH /api/workspace), shown in the sidebar's workspace menu.

export function WorkspaceGeneral() {
  const m = useT();
  const ws = useTree().tree?.workspace ?? { name: null, icon: null };
  const [name, setName] = useState(ws.name ?? '');
  const [icon, setIcon] = useState(ws.icon ?? '');
  const [busy, setBusy] = useState(false);
  const signupId = useId();
  const signupOpen = ws.signup_open !== false;

  // Applies at once (no Save): closing it only affects new requests.
  const setSignupOpen = async (on: boolean) => {
    try {
      await api.patchWorkspace({ signup_open: on });
      await refreshTree();
    } catch (err) {
      toast((err as Error).message);
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const fields: { name?: string; icon?: string | null } = {};
    if (name.trim() && name.trim() !== (ws.name ?? '')) fields.name = name.trim();
    if ((icon.trim() || null) !== ws.icon) fields.icon = icon.trim() || null;
    if (!Object.keys(fields).length || busy) return;
    setBusy(true);
    try {
      await api.patchWorkspace(fields);
      await refreshTree();
      toast(m.settings.workspaceSaved);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="settings-page" data-testid="settings-workspace" onSubmit={save}>
      <SettingsHeading>{m.settings.workspaceGeneral}</SettingsHeading>
      <div className="ts-name-row settings-workspace-row">
        <label className="field ts-icon-field">
          <span className="field-label">{m.settings.workspaceIcon}</span>
          <input className="text-input" value={icon} maxLength={8} placeholder={[...workspaceLabel(ws.name)][0]} onChange={(e) => setIcon(e.target.value)} />
        </label>
        <label className="field ts-name-field">
          <span className="field-label">{m.settings.workspaceName}</span>
          <input className="text-input" value={name} maxLength={100} placeholder={m.appName} onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      <p className="settings-row-hint">{m.settings.workspaceHint}</p>
      <div className="settings-form-actions">
        <button type="submit" className="primary-button small" disabled={busy}>
          {m.settings.save}
        </button>
      </div>
      <SettingRow label={m.settings.signupOpen} hint={signupOpen ? m.settings.signupOpenHint : m.settings.signupClosedHint} htmlFor={signupId}>
        <Switch id={signupId} checked={signupOpen} onChange={(on) => void setSignupOpen(on)} />
      </SettingRow>
    </form>
  );
}
