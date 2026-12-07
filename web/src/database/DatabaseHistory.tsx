import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError, type DbVersion } from '../api';
import { HistoryList, RestoreConfirm, type HistoryItem } from '../history/HistoryPanel';
import '../history/history.css';
import { errorText, formatDate, useT } from '../i18n';
import { useOverlayHistory } from '../ui/overlay-history';
import { panelTag, phonePanelAttrs, wrapTab } from '../ui/phone-panel';
import { useIsPhone } from '../ui/viewport';
import { toast } from '../ui/toast';
import { PropertyName } from './Table';

// A database's version history (Plan 4 Task 11, parity §2.17 "Veritabanı geri yükleme"), opened
// from the topbar ("Geçmiş", "⋯ › Sürüm geçmişi") by people with `edit` on it. It is the page
// panel's list and restore window (history/HistoryPanel.tsx) over the database's versions
// (GET /api/pages/:id/history, the Workspace DO's snapshots): choosing one shows its preview in
// place of the table (the DO's JSON: its properties and the rows the reader may see, and how many
// rows it held). "Geri yükle" asks first, then restores: rows and properties go back to that
// version, row bodies stay. Refusals in the user's words: a locked database (409 page_locked),
// the hourly limit (429 restore_limited, with the minutes Retry-After gives), a type the version
// changes while some rows are not the restorer's to edit (409 conversion_restricted, P4-R72).

export type ShownVersion = DbVersion & { at: number };

const DATE: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };

/** A restore's refusal in the user's words. */
export function restoreError(e: unknown, m: ReturnType<typeof useT>): string {
  if (e instanceof ApiError) {
    const p = e.params ?? {};
    if (e.code === 'conversion_restricted') return m.database.history.conversion(String(p.property ?? ''));
    if (e.code === 'restore_limited') return m.database.history.limited(Number(p.max ?? 10), Math.max(1, Math.ceil((e.retryAfter ?? 3600) / 60)));
  }
  return errorText(e, m);
}

export function DatabaseHistory(props: { dbId: string; onPreview(v: ShownVersion | null): void; onRestored(): void; onClose(): void }) {
  useOverlayHistory(true, props.onClose); // phone: full screen, Back closes it
  const phone = useIsPhone();
  const Panel = panelTag(phone);
  const m = useT();
  const { dbId } = props;
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready'>('loading');
  const [selected, setSelected] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null);
  const loading = useRef(false);
  const cb = useRef(props);
  cb.current = props;

  const load = async (before: number | null) => {
    if (loading.current) return;
    loading.current = true;
    try {
      const r = await api.dbHistory(dbId, before);
      const more = r.versions.map((v) => ({
        id: v.id,
        at: v.at,
        names: v.actors.map((a) => a.name).filter(Boolean).join(', '),
        restoredFrom: v.restored_from !== null ? v.restored_from_at : null,
      }));
      setItems((list) => (before === null ? more : [...list, ...more.filter((x) => !list.some((y) => y.id === x.id))]));
      setNext(r.next);
      setStatus('ready');
    } catch (e) {
      toast(errorText(e));
      setStatus('ready');
    } finally {
      loading.current = false;
    }
  };

  useEffect(() => {
    panel.current?.focus();
    void load(null);
    const el = panel.current;
    return () => {
      cb.current.onPreview(null);
      if (el && (el.contains(document.activeElement) || document.activeElement === document.body)) {
        document.querySelector<HTMLElement>('[data-testid="history-button"]')?.focus();
      }
    };
    // Once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dbId]);

  /** The version chosen last: an older choice's answer arriving after it is dropped (M3). */
  const wanted = useRef<string | null>(null);
  const show = async (id: string) => {
    setSelected(id);
    wanted.current = id;
    const item = items.find((x) => x.id === id);
    try {
      const v = await api.dbVersion(dbId, id);
      if (wanted.current === id) props.onPreview({ ...v, at: item?.at ?? 0 });
    } catch (e) {
      if (wanted.current === id) toast(errorText(e));
    }
  };

  const restore = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      await api.restoreDbVersion(dbId, selected);
      setConfirm(false);
      props.onRestored();
      props.onClose();
    } catch (e) {
      setError(restoreError(e, m));
      setBusy(false);
    }
  };

  const host = document.querySelector<HTMLElement>('[data-testid="main"]') ?? document.body;
  return createPortal(
    <Panel
      ref={panel}
      className="history-panel"
      aria-label={m.database.history.title}
      tabIndex={-1}
      data-testid="history-panel"
      {...phonePanelAttrs(phone)}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !confirm) {
          e.stopPropagation();
          props.onClose();
        } else if (phone) wrapTab(e, panel.current);
      }}
    >
      <header className="history-head">
        <h2 className="history-title">{m.database.history.title}</h2>
        <button type="button" className="icon-button" aria-label={m.history.close} title={m.history.close} onClick={props.onClose}>
          <X size={18} />
        </button>
      </header>
      <div className="history-list-wrap" aria-busy={status === 'loading' || undefined}>
        {status === 'ready' && items.length === 0 && (
          <p className="history-empty" data-testid="history-empty">
            {m.database.history.empty}
          </p>
        )}
        <HistoryList items={items} selected={selected} hasMore={next !== null} onLoadMore={() => void load(next)} onSelect={(id) => void show(id)} />
      </div>
      {selected && (
        <footer className="history-foot">
          <button
            type="button"
            className="primary-button"
            disabled={busy}
            onClick={() => {
              setError(null);
              setConfirm(true);
            }}
          >
            {m.database.history.restore}
          </button>
        </footer>
      )}
      {confirm && (
        <RestoreConfirm
          text={m.database.history.confirmText}
          busy={busy}
          error={error}
          onCancel={() => setConfirm(false)}
          onConfirm={() => void restore()}
        />
      )}
    </Panel>,
    host,
  );
}

/** A version in place of the table: its date, how many rows it held, its properties and the titles of the rows the reader may see. */
export function DatabasePreview({ version }: { version: ShownVersion }) {
  const m = useT();
  return (
    <section className="db-preview" aria-label={m.database.history.preview(formatDate(version.at, DATE))} data-testid="db-version-preview">
      <p className="db-preview-head">
        <span>{m.database.history.preview(formatDate(version.at, DATE))}</span>
        <span className="db-preview-count">{m.database.history.rows(version.row_count)}</span>
      </p>
      <div className="db-preview-props" role="list" aria-label={m.database.properties}>
        {version.schema.properties.map((p) => (
          <span key={p.id} role="listitem" className="db-preview-prop">
            <PropertyName prop={p} />
          </span>
        ))}
      </div>
      <ul className="db-preview-rows" aria-label={m.database.table}>
        {version.rows.map((r) => (
          <li key={r.id} className="db-preview-row">
            {r.title || m.untitled}
          </li>
        ))}
      </ul>
    </section>
  );
}
