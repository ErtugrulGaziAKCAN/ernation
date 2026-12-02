import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { viewerZone } from '../database/db-store';
import { errorText, getLocale, useT } from '../i18n';
import { Modal } from '../ui/Modal';
import { toast } from '../ui/toast';
import { downloadExport, EXPORT_MAX_FILE_BYTES, EXPORT_MAX_PAGES, ExportTooLarge, runExport, type ExportOptions, type ExportTarget } from './export-run';
import './io.css';

// "Dışa aktar" (Plan 6 Task 9): Notion's export window. Markdown and CSV only; for a page its
// sub-pages (with or without folders) and its files, for a database the current view or every row
// and the rows' bodies. While it runs it shows its progress; "İptal" stops every request. The file
// is saved through an `<a download>` (the desktop app's Save dialog, Task 7).

const DEFAULTS: ExportOptions = { subpages: true, folders: true, files: true, db_scope: 'view', row_bodies: false };

export function ExportDialog(props: { target: ExportTarget; onClose(): void }) {
  const m = useT();
  const t = m.exportDialog;
  const { target, onClose } = props;
  const isDb = 'database' in target;
  const [opts, setOpts] = useState<ExportOptions>(isDb ? { ...DEFAULTS, subpages: false } : DEFAULTS);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ctrl = useRef<AbortController | null>(null);
  // Closing the window stops a running export.
  useEffect(() => () => ctrl.current?.abort(), []);
  const set = (patch: Partial<ExportOptions>) => setOpts((o) => ({ ...o, ...patch }));

  const start = async () => {
    const c = new AbortController();
    ctrl.current = c;
    setError(null);
    setProgress({ done: 0, total: 1 });
    const gen = runExport(target, opts, {
      plan: api.export.plan,
      planRows: api.export.planRows,
      pages: api.export.pages,
      visible: api.export.visible,
      csv: api.export.csv,
      file: api.export.file,
      origin: window.location.origin,
      tz: viewerZone(),
      locale: getLocale(),
      text: { inaccessible: t.inaccessible, untitled: m.untitled },
      signal: c.signal,
    });
    let finished = false;
    try {
      for (;;) {
        const r = await gen.next();
        if (c.signal.aborted) return;
        if (r.done) {
          finished = true;
          downloadExport(r.value);
          toast(r.value.problems.length ? `${t.finished}. ${t.failedFiles(r.value.problems.length)}` : t.finished);
          onClose();
          return;
        }
        setProgress(r.value);
      }
    } catch (e) {
      if (c.signal.aborted) return;
      const tooLarge = e instanceof ExportTooLarge || (e as { code?: unknown })?.code === 'export_too_large';
      setError(tooLarge ? t.tooLarge(EXPORT_MAX_PAGES, EXPORT_MAX_FILE_BYTES / 1024 / 1024) : errorText(e));
      setProgress(null);
    } finally {
      // Stopped between two steps: the generator ends there and lets the leave guard go (F29).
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
  const toggle = (id: string, label: string, checked: boolean, onChange: (on: boolean) => void, disabled = false) => (
    <label className={`io-row${disabled ? ' disabled' : ''}`} htmlFor={id}>
      <span className="io-row-label">{label}</span>
      <input id={id} type="checkbox" role="switch" className="io-switch" checked={checked} aria-checked={checked} disabled={disabled || running} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );

  return (
    <Modal label={t.title} onClose={cancel} className="narrow io-export">
      <div className="modal-body" data-testid="export-dialog">
        <label className="io-row" htmlFor="export-format">
          <span className="io-row-label">{t.format}</span>
          <select id="export-format" className="io-select" disabled={running} value="md">
            <option value="md">{t.markdownCsv}</option>
          </select>
        </label>
        {isDb && (
          <label className="io-row" htmlFor="export-scope">
            <span className="io-row-label">{t.database}</span>
            <select id="export-scope" className="io-select" disabled={running} value={opts.db_scope} onChange={(e) => set({ db_scope: e.target.value as ExportOptions['db_scope'] })}>
              <option value="view">{t.currentView}</option>
              <option value="all">{t.allRows}</option>
            </select>
          </label>
        )}
        {isDb && toggle('export-row-bodies', t.rowBodies, opts.row_bodies, (on) => set({ row_bodies: on }))}
        {!isDb && toggle('export-subpages', t.subpages, opts.subpages, (on) => set({ subpages: on }))}
        {!isDb && toggle('export-folders', t.folders, opts.folders && opts.subpages, (on) => set({ folders: on }), !opts.subpages)}
        {toggle('export-files', t.files, opts.files, (on) => set({ files: on }))}
        {running && (
          <div className="io-progress" role="status" data-testid="export-progress">
            <progress max={progress.total} value={progress.done} aria-label={t.progress(progress.done, progress.total)} />
            <span>{t.progress(progress.done, progress.total)}</span>
          </div>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions io-actions">
          <button type="button" className="secondary-button" onClick={cancel}>
            {t.cancel}
          </button>
          <button type="button" className="primary-button" disabled={running} data-testid="export-start" onClick={() => void start()}>
            {t.title}
          </button>
        </div>
      </div>
    </Modal>
  );
}
