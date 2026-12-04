import { useEffect, useRef, useState } from 'react';
import { viewerZone } from '../database/db-store';
import { downloadExport } from '../io/export-run';
import { runWorkspaceExport, type WorkspaceExportOptions } from '../io/workspace-export';
import { errorText, getLocale, useT } from '../i18n';
import { useTree } from '../shell/tree-store';
import { Modal } from '../ui/Modal';
import { toast } from '../ui/toast';
import { SettingRow } from './SettingsParts';
import '../io/io.css';

// Ayarlar › Çalışma alanı › Genel › "Çalışma alanını dışa aktar" (Plan 9 Task 7; the owner only,
// as the whole Genel page): every page the owner can open, as Markdown and CSV in ZIP parts. The
// parts go into a folder the owner picks where the browser can (showDirectoryPicker: Chromium and
// the desktop app), else they are downloaded one after another. "İptal" stops every request.

type DirectoryPicker = (options?: { mode?: 'read' | 'readwrite'; id?: string; startIn?: string }) => Promise<FileSystemDirectoryHandle>;

/**
 * The folder picker where there is one. A cancelled picker stops the export (AbortError); a refused
 * one (no permission, e.g. an older desktop app) falls back to downloading the parts.
 */
function directoryPicker(): (() => Promise<FileSystemDirectoryHandle | null>) | undefined {
  const picker = (window as unknown as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
  if (typeof picker !== 'function') return undefined;
  return async () => {
    try {
      return await picker.call(window, { mode: 'readwrite', id: 'ernation-export', startIn: 'downloads' });
    } catch (e) {
      if ((e as { name?: unknown })?.name === 'AbortError') throw e;
      return null;
    }
  };
}

function WorkspaceExportDialog({ onClose }: { onClose(): void }) {
  const m = useT();
  const t = m.workspaceExport;
  const x = m.exportDialog;
  const workspace = useTree().tree?.workspace?.name ?? null;
  const [opts, setOpts] = useState<WorkspaceExportOptions>({ files: true, folders: true });
  const [progress, setProgress] = useState<{ done: number; total: number; part: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  // Closing the window stops a running export.
  useEffect(() => () => ctrl.current?.abort(), []);

  const start = async () => {
    const c = new AbortController();
    ctrl.current = c;
    setError(null);
    setProgress({ done: 0, total: 0, part: 1 });
    const pickDirectory = directoryPicker();
    // The first step runs inside this click: the folder picker needs the user's gesture.
    const gen = runWorkspaceExport(opts, {
      ...(pickDirectory ? { pickDirectory } : {}),
      download: (blob, name) => downloadExport({ blob, name, problems: [] }),
      signal: c.signal,
      workspace,
      tz: viewerZone(),
      locale: getLocale(),
    });
    let finished = false;
    try {
      for (;;) {
        const r = await gen.next();
        if (c.signal.aborted) return;
        if (r.done) {
          finished = true;
          toast(r.value.problems.length ? `${t.finished(r.value.parts)}. ${t.problems(r.value.problems.length)}` : t.finished(r.value.parts));
          onClose();
          return;
        }
        setProgress(r.value);
      }
    } catch (e) {
      if (c.signal.aborted) return;
      setProgress(null);
      // The folder picker closed without a folder: nothing started.
      if ((e as { name?: unknown })?.name === 'AbortError') return;
      setError(errorText(e));
    } finally {
      if (!finished) void gen.return(undefined as never).catch(() => {});
      if (ctrl.current === c) ctrl.current = null;
    }
  };

  const cancel = () => {
    if (ctrl.current) {
      ctrl.current.abort();
      ctrl.current = null;
      setProgress(null);
      return;
    }
    onClose();
  };

  const running = progress !== null;
  const label = progress === null ? '' : progress.total > 0 ? t.progress(progress.done, progress.total, progress.part) : t.planning;
  const toggle = (id: string, label: string, checked: boolean, onChange: (on: boolean) => void) => (
    <label className="io-row" htmlFor={id}>
      <span className="io-row-label">{label}</span>
      <input id={id} type="checkbox" role="switch" className="io-switch" checked={checked} aria-checked={checked} disabled={running} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );

  return (
    <Modal label={t.entry} title={t.entry} onClose={cancel} className="narrow io-export">
      <div className="modal-body" data-testid="workspace-export-dialog">
        <label className="io-row" htmlFor="workspace-export-format">
          <span className="io-row-label">{x.format}</span>
          <select id="workspace-export-format" className="io-select" disabled={running} value="md">
            <option value="md">{x.markdownCsv}</option>
          </select>
        </label>
        {toggle('workspace-export-files', x.files, opts.files, (on) => setOpts((o) => ({ ...o, files: on })))}
        {toggle('workspace-export-folders', x.folders, opts.folders, (on) => setOpts((o) => ({ ...o, folders: on })))}
        <p className="io-note">{t.note}</p>
        <p className="io-note">{t.archivedNote}</p>
        <p className="io-note">{t.snapshotNote}</p>
        {running && (
          <div className="io-progress" role="status" data-testid="workspace-export-progress">
            {/* While the plan is read the total is not known: an indeterminate bar (review F13). */}
            {progress.total > 0 ? <progress max={progress.total} value={progress.done} aria-label={label} /> : <progress aria-label={label} />}
            <span>{label}</span>
          </div>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions io-actions">
          <button type="button" className="secondary-button" onClick={cancel}>
            {x.cancel}
          </button>
          <button type="button" className="primary-button" disabled={running} data-testid="workspace-export-start" onClick={() => void start()}>
            {x.title}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** The Genel page's row: the button that opens the export window. */
export function WorkspaceExport() {
  const m = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <SettingRow label={m.workspaceExport.entry} hint={m.workspaceExport.note}>
        <button type="button" className="secondary-button small" data-testid="workspace-export-open" onClick={() => setOpen(true)}>
          {m.exportDialog.title}
        </button>
      </SettingRow>
      {open && <WorkspaceExportDialog onClose={() => setOpen(false)} />}
    </>
  );
}
