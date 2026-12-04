import { TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { api, type WorkspaceUsage } from '../api';
import { useLocale, useT } from '../i18n';
import { refreshTree, useTree } from '../shell/tree-store';
import { toast } from '../ui/toast';
import { SettingRow, SettingsHeading, Switch } from './SettingsParts';
import { WorkspaceExport } from './WorkspaceExport';
import { workspaceLabel } from './settings-model';

// Çalışma alanı > Genel (the owner only, R20): the workspace's name and icon
// (meta, PATCH /api/workspace), shown in the sidebar's workspace menu, and the
// size limit of one uploaded file (`max_file_mb`, 1–100 MB; the server checks it), and the
// storage (GET /api/workspace/usage): the D1 database against its 500 MB limit and the files
// against theirs, with a warning above 70 %, where version history starts to be thinned (F3); and
// "Çalışma alanını dışa aktar" (Plan 9 Task 7): every page the owner can open, in ZIP parts.

/** Bytes as decimal MB / GB in the UI's locale ("12,3 MB", "4,29 GB"). */
export function formatBytes(bytes: number, locale: string): string {
  const gb = bytes >= 1e9;
  const v = bytes / (gb ? 1e9 : 1e6);
  const n = new Intl.NumberFormat(locale, { maximumFractionDigits: v < 10 ? 2 : v < 100 ? 1 : 0 }).format(v);
  return `${n} ${gb ? 'GB' : 'MB'}`;
}

/** The storage lines and, above the warning share, the thinning notice. */
function StorageUsage() {
  const m = useT();
  const locale = useLocale();
  const [usage, setUsage] = useState<WorkspaceUsage | null>(null);
  useEffect(() => {
    let live = true;
    api.workspaceUsage().then((u) => live && setUsage(u), () => undefined);
    return () => {
      live = false;
    };
  }, []);
  if (!usage) return null;
  const share = usage.d1.limit > 0 ? usage.d1.bytes / usage.d1.limit : 0;
  const fmt = (n: number) => formatBytes(n, locale === 'tr' ? 'tr-TR' : 'en-US');
  return (
    <div className="settings-usage" data-testid="workspace-usage">
      <SettingRow
        label={m.settings.storage}
        hint={
          <>
            {m.settings.storageDatabase(fmt(usage.d1.bytes), fmt(usage.d1.limit))}
            <br />
            {m.settings.storageFiles(fmt(usage.files.bytes), fmt(usage.files.limit))}
          </>
        }
      >
        {null}
      </SettingRow>
      {share > usage.d1.warn_at && (
        <div className="settings-warning" role="status" data-testid="storage-warning">
          <TriangleAlert size={16} aria-hidden />
          <span>{m.settings.storageWarning(Math.min(100, Math.floor(share * 100)))}</span>
        </div>
      )}
    </div>
  );
}

export function WorkspaceGeneral() {
  const m = useT();
  const ws = useTree().tree?.workspace ?? { name: null, icon: null };
  const [name, setName] = useState(ws.name ?? '');
  const [icon, setIcon] = useState(ws.icon ?? '');
  const [maxFile, setMaxFile] = useState(String(ws.max_file_mb ?? 20));
  const [busy, setBusy] = useState(false);
  const signupId = useId();
  const maxFileId = useId();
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
    const fields: { name?: string; icon?: string | null; max_file_mb?: number } = {};
    if (name.trim() && name.trim() !== (ws.name ?? '')) fields.name = name.trim();
    if ((icon.trim() || null) !== ws.icon) fields.icon = icon.trim() || null;
    // The field's min/max/step stop a submit outside 1–100; the server checks it again (invalid_file_limit).
    if (maxFile.trim() && Number(maxFile) !== ws.max_file_mb) fields.max_file_mb = Number(maxFile);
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
      <SettingRow label={m.settings.maxFileMb} htmlFor={maxFileId}>
        <input
          id={maxFileId}
          className="text-input settings-number-input"
          type="number"
          inputMode="numeric"
          min={1}
          max={100}
          step={1}
          value={maxFile}
          onChange={(e) => setMaxFile(e.target.value)}
        />
      </SettingRow>
      <div className="settings-form-actions">
        <button type="submit" className="primary-button small" disabled={busy}>
          {m.settings.save}
        </button>
      </div>
      <SettingRow label={m.settings.signupOpen} hint={signupOpen ? m.settings.signupOpenHint : m.settings.signupClosedHint} htmlFor={signupId}>
        <Switch id={signupId} checked={signupOpen} onChange={(on) => void setSignupOpen(on)} />
      </SettingRow>
      <StorageUsage />
      <WorkspaceExport />
    </form>
  );
}
