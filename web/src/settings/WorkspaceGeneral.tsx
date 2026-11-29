import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { tr } from '../i18n/tr';
import { refreshTree, useTree } from '../shell/tree-store';
import { toast } from '../ui/toast';
import { SettingsHeading } from './SettingsParts';
import { workspaceLabel } from './settings-model';

// Çalışma alanı > Genel (the owner only, R20): the workspace's name and icon
// (meta, PATCH /api/workspace), shown in the sidebar's workspace menu.

export function WorkspaceGeneral() {
  const ws = useTree().tree?.workspace ?? { name: null, icon: null };
  const [name, setName] = useState(ws.name ?? '');
  const [icon, setIcon] = useState(ws.icon ?? '');
  const [busy, setBusy] = useState(false);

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
      toast(tr.settings.workspaceSaved);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="settings-page" data-testid="settings-workspace" onSubmit={save}>
      <SettingsHeading>{tr.settings.workspaceGeneral}</SettingsHeading>
      <div className="ts-name-row settings-workspace-row">
        <label className="field ts-icon-field">
          <span className="field-label">{tr.settings.workspaceIcon}</span>
          <input className="text-input" value={icon} maxLength={8} placeholder={[...workspaceLabel(ws.name)][0]} onChange={(e) => setIcon(e.target.value)} />
        </label>
        <label className="field ts-name-field">
          <span className="field-label">{tr.settings.workspaceName}</span>
          <input className="text-input" value={name} maxLength={100} placeholder={tr.appName} onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      <p className="settings-row-hint">{tr.settings.workspaceHint}</p>
      <div className="settings-form-actions">
        <button type="submit" className="primary-button small" disabled={busy}>
          {tr.settings.save}
        </button>
      </div>
    </form>
  );
}
