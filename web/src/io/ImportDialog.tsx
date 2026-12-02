import { CSV_IMPORT_MAX_BYTES, csvImportPlan, readCsv } from '@ernation/shared';
import { ChevronDown } from 'lucide-react';
import { useRef, useState } from 'react';
import { api, type ParentRef, type User } from '../api';
import { errorText, useT, type Messages } from '../i18n';
import { TargetPicker } from '../shell/MovePicker';
import { useTree } from '../shell/tree-store';
import type { Model } from '../shell/tree-model';
import { Modal } from '../ui/Modal';
import { TabStrip } from '../ui/TabStrip';
import { CsvMapping } from './CsvMapping';
import { openImport, useImportRequest, type ImportRequest } from './import-ui';
import { importDeps, ImportRefused, MARKDOWN_TYPES, runImport, type ImportJob, type ImportProgress, type ImportResult } from './import-run';
import './import.css';

// The import window (Plan 6 Task 10). Opened from the sidebar's "İçe aktar" (it asks where the
// result goes: Özel, a teamspace or a page), a page's "⋯ › İçe aktar" (into that page) and a
// database's "⋯ › CSV ile birleştir" (new rows of that database, after the column mapping).
// "Metin ve Markdown" makes one page per file; "CSV" a new database. While it runs it shows
// "İçe aktarılıyor… {done}/{total}" and "İptal" (stops after the current call); then a summary.

/** The import window, mounted once by the shell (lazily: this module loads when it first opens). */
export default function ImportWindow({ user }: { user: User }) {
  const r = useImportRequest();
  const { model } = useTree();
  if (!r || !model) return null;
  return <ImportDialog request={r} model={model} meId={user.id} onClose={() => openImport(null)} />;
}

type Kind = 'markdown' | 'csv';
type Phase =
  | { name: 'choose' }
  | { name: 'mapping'; file: File; header: string[]; columns: (string | null)[]; unmatched: string[] }
  | { name: 'running'; progress: ImportProgress; confirm: { text: string; answer(go: boolean): void } | null }
  | { name: 'done'; kind: Kind; result: ImportResult };

/** The label of where the result goes. */
function targetLabel(model: Model, target: ParentRef, m: Messages): string {
  if (target.kind === 'private') return m.importer.private;
  if (target.kind === 'teamspace') return model.teamspaces.find((t) => t.id === target.id)?.name ?? m.untitled;
  return model.byId.get(target.id)?.title || m.untitled;
}

/** Problems shown under the summary at most (the rest are counted). */
const SHOWN_PROBLEMS = 20;

export function ImportDialog(props: { request: ImportRequest; model: Model; meId: string; onClose(): void }) {
  const m = useT();
  const { request: req, model, meId, onClose } = props;
  const merge = req.merge ?? null;
  const [kind, setKind] = useState<Kind>(merge ? 'csv' : 'markdown');
  const [target, setTarget] = useState<ParentRef>(req.target ?? { kind: 'private', id: meId });
  const [picking, setPicking] = useState<HTMLElement | null>(null);
  const [phase, setPhase] = useState<Phase>({ name: 'choose' });
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const running = phase.name === 'running';

  const start = async (job: ImportJob) => {
    cancelled.current = false;
    setError(null);
    setPhase({ name: 'running', progress: { done: 0, total: 0 }, confirm: null });
    const deps = importDeps(m, {
      cancelled: () => cancelled.current,
      confirm: (text) =>
        new Promise<boolean>((resolve) =>
          setPhase((p) => (p.name === 'running' ? { ...p, confirm: { text, answer: (go) => (setPhase({ ...p, confirm: null }), resolve(go)) } } : p)),
        ),
    });
    try {
      const it = runImport(job, merge ? { kind: 'page', id: merge.id } : target, deps);
      for (;;) {
        const r = await it.next();
        if (r.done) {
          // A declined quota question made nothing: back to the start.
          if (r.value.declined) setPhase({ name: 'choose' });
          else setPhase({ name: 'done', kind: job.kind === 'markdown' ? 'markdown' : 'csv', result: r.value });
          return;
        }
        const progress = r.value;
        setPhase((p) => (p.name === 'running' ? { ...p, progress } : p));
      }
    } catch (e) {
      setError(e instanceof ImportRefused ? e.message : errorText(e, m));
      setPhase({ name: 'choose' });
    }
  };

  const picked = async (files: File[]) => {
    if (files.length === 0) return;
    if (kind === 'markdown') return void start({ kind: 'markdown', files });
    const file = files[0]!;
    if (!merge) return void start({ kind: 'csv_new', file });
    // A merge shows the column mapping first, auto-matched by name (a huge file is never read, review m2).
    if (file.size > CSV_IMPORT_MAX_BYTES) return setError(m.importer.fileTooLarge(CSV_IMPORT_MAX_BYTES / 1024));
    try {
      const { header } = readCsv(await file.text());
      if (header.length === 0) return setError(m.importer.noHeader);
      const plan = csvImportPlan(header, merge.schema);
      setPhase({ name: 'mapping', file, header, columns: plan.columns.map((c) => c.property), unmatched: plan.columns.filter((c) => c.property === null).map((c) => c.name) });
    } catch (e) {
      setError(errorText(e, m));
    }
  };

  const close = () => {
    // Closing while it runs is "İptal": the import stops after the current call.
    if (running) cancelled.current = true;
    else onClose();
  };

  // "Nereye?" (only when the window was opened without a place), the file picker and a refusal.
  const chooser = (
    <div className="import-choose">
      {!merge && !req.target && (
        <div className="import-row">
          <span className="import-row-label">{m.importer.where}</span>
          <button type="button" className="secondary-button import-target" data-testid="import-target" aria-haspopup="dialog" onClick={(e) => setPicking(e.currentTarget)}>
            <span className="import-target-label">{targetLabel(model, target, m)}</span>
            <ChevronDown size={14} aria-hidden />
          </button>
        </div>
      )}
      <input
        ref={input}
        type="file"
        hidden
        multiple={kind === 'markdown'}
        accept={kind === 'markdown' ? MARKDOWN_TYPES.join(',') : '.csv,text/csv'}
        data-testid="import-file"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          void picked(files);
        }}
      />
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" className="primary-button" data-testid="import-choose" onClick={() => input.current?.click()}>
          {m.importer.choose}
        </button>
      </div>
    </div>
  );

  return (
    <Modal label={merge ? m.importer.merge : m.importer.entry} onClose={close} className="import-dialog">
      <div className="modal-body" data-testid="import-dialog">
        {phase.name === 'choose' &&
          (merge ? (
            chooser
          ) : (
            <TabStrip
              label={m.importer.entry}
              tabs={[
                { key: 'markdown', label: m.importer.markdown },
                { key: 'csv', label: m.importer.csv },
              ]}
              value={kind}
              onChange={(k) => {
                setKind(k);
                setError(null);
              }}
            >
              {chooser}
            </TabStrip>
          ))}
        {phase.name === 'mapping' && merge && (
          <>
            <CsvMapping header={phase.header} schema={merge.schema} columns={phase.columns} unmatched={phase.unmatched} onChange={(columns) => setPhase({ ...phase, columns })} />
            <div className="modal-actions">
              <button type="button" className="secondary-button" onClick={onClose}>
                {m.importer.cancel}
              </button>
              <button type="button" className="primary-button" data-testid="import-start" onClick={() => void start({ kind: 'csv_merge', file: phase.file, database: merge.id, columns: phase.columns })}>
                {m.importer.entry}
              </button>
            </div>
          </>
        )}
        {phase.name === 'running' &&
          (phase.confirm ? (
            <>
              <p className="modal-text" data-testid="import-quota">
                {phase.confirm.text}
              </p>
              <div className="modal-actions">
                <button type="button" className="secondary-button" onClick={() => phase.confirm!.answer(false)}>
                  {m.importer.cancel}
                </button>
                <button type="button" className="primary-button" onClick={() => phase.confirm!.answer(true)}>
                  {m.importer.continue}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="modal-text" role="status" data-testid="import-progress">
                {m.importer.progress(phase.progress.done, phase.progress.total)}
              </p>
              <progress className="import-progress" max={Math.max(1, phase.progress.total)} value={phase.progress.done} aria-hidden />
              <div className="modal-actions">
                <button type="button" className="secondary-button" data-testid="import-cancel" onClick={() => (cancelled.current = true)}>
                  {m.importer.cancel}
                </button>
              </div>
            </>
          ))}
        {phase.name === 'done' && <Summary kind={phase.kind} result={phase.result} onClose={onClose} />}
      </div>
      {picking && (
        <TargetPicker
          anchor={picking}
          model={model}
          meId={meId}
          onClose={() => setPicking(null)}
          onPick={(parent) => {
            setPicking(null);
            setError(null);
            if (parent.kind !== 'page') return setTarget(parent);
            // The tree does not say whether a page is locked: ask, as the page's "⋯" does (review m8).
            void api.getPage(parent.id).then(
              (p) => (p.locked ? setError(m.importer.targetLocked) : setTarget(parent)),
              (e) => setError(errorText(e, m)),
            );
          }}
        />
      )}
    </Modal>
  );
}

function Summary({ kind, result, onClose }: { kind: Kind; result: ImportResult; onClose(): void }) {
  const m = useT();
  const shown = result.problems.slice(0, SHOWN_PROBLEMS);
  const failed = kind === 'markdown' ? result.problems.length : 0;
  return (
    <div data-testid="import-summary">
      <p className="modal-text" role="status">
        {kind === 'markdown' ? m.importer.pages(result.created) : m.importer.rows(result.created)}
        {result.cancelled ? ` · ${m.importer.cancelled}` : ''}
      </p>
      {failed > 0 && <p className="modal-text import-failed">{m.importer.failed(failed)}</p>}
      {shown.length > 0 && (
        <ul className="import-problems" data-testid="import-problems">
          {shown.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
          {result.problems.length > shown.length && <li>{m.importer.moreProblems(result.problems.length - shown.length)}</li>}
        </ul>
      )}
      <div className="modal-actions">
        <button type="button" className="primary-button" onClick={onClose}>
          {m.importer.close}
        </button>
      </div>
    </div>
  );
}
