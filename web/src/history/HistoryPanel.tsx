import type { VersionError, VersionOperationResult, VersionSelection, VersionSnapshot, VersioningState } from '@blocknote/core/extensions';
import { fillParams } from '@ernation/shared';
import { X } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { AnyEditor } from '../editor/actions';
import { formatDate, useT, type Messages } from '../i18n';
import { Modal } from '../ui/Modal';
import { useOverlayHistory } from '../ui/overlay-history';
import { panelTag, phonePanelAttrs, wrapTab } from '../ui/phone-panel';
import { useIsPhone } from '../ui/viewport';
import { toast } from '../ui/toast';
import { errorCode, type HistoryMeta } from './storage';
import './history.css';

// The version history panel (parity 2.17, Plan 3 Task 10), beside the page: the page room's
// versions, newest first (date and the editors' names; a restore says which version it restored).
// It drives BlockNote's versioning controller (YjsVersioningExtension in editor/options.ts): while
// it is open the editor shows the chosen version read-only (a fork of the live document, which
// keeps syncing underneath) and text can be selected and copied from it. "Değişiklikleri göster"
// compares the shown version with the one before it (history/diff.ts). "Geri yükle" asks first,
// then restores through the room; the editor goes back to the live page, which now holds it.
// Opened from the topbar ("Geçmiş", "⋯ › Sürüm geçmişi") for content-write levels only.

/** The controller BlockNote registers under the key `versioning` (the methods the panel uses). */
type Versioning = {
  store: { readonly state: VersioningState; subscribe(listener: () => void): () => void };
  open(): boolean;
  close(): void;
  list(): Promise<VersionOperationResult>;
  loadMore(): Promise<VersionOperationResult>;
  select(target: VersionSelection, options?: { compareTo?: string }): Promise<VersionOperationResult>;
  restore(id: string): Promise<VersionOperationResult>;
};
type Diff = { clear(): void };

const DATE: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };

/** A failed restore or read in the user's words: the server's code when it sent one (`page_locked` is a 409 too). */
function failureText(error: VersionError, m: Messages): string {
  const { code, params } = errorCode(error);
  if (code && Object.hasOwn(m.errors, code)) return fillParams(m.errors[code as keyof Messages['errors']], params);
  switch (error.type) {
    case 'network':
    case 'timeout':
      return m.offline;
    case 'forbidden':
      return m.errors.forbidden;
    case 'not-found':
      return m.errors.version_not_found;
    case 'conflict':
      return m.errors.page_conflict;
    default:
      return error.status === 503 ? m.errors.content_save_retry : error.status === 413 ? m.errors.page_content_full : m.unexpected;
  }
}

export function HistoryPanel({ editor, onClose }: { editor: AnyEditor; onClose: () => void }) {
  const m = useT();
  const versioning = editor.getExtension('versioning') as unknown as Versioning;
  const diff = editor.getExtension('diffVersioning') as unknown as Diff;
  const state = useSyncExternalStore(
    (cb) => versioning.store.subscribe(() => cb()),
    () => versioning.store.state,
  );
  const [showChanges, setShowChanges] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useOverlayHistory(true, onClose); // phone: full screen, Back closes it
  const phone = useIsPhone();
  const Panel = panelTag(phone);

  useEffect(() => {
    try {
      if (!versioning.open()) return;
    } catch {
      toast(m.unexpected);
      close.current();
      return;
    }
    const el = panel.current;
    el?.focus();
    void versioning.list().then((r) => r.status === 'error' && toast(failureText(r.error, m)));
    return () => {
      diff.clear();
      versioning.close();
      // Focus inside the panel goes back to the topbar's "Geçmiş" (the panel's node is gone by now).
      if (el && (el.contains(document.activeElement) || document.activeElement === document.body)) {
        document.querySelector<HTMLElement>('[data-testid="history-button"]')?.focus();
      }
    };
    // Once per opening: the language may change while it is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [versioning, diff]);

  const versions = state.mode === 'versions' ? state.history : null;
  const rows: VersionSnapshot[] = versions?.data ?? [];
  const nextCursor = state.mode === 'versions' ? state.nextCursor : undefined;
  const shown = state.mode === 'versions' ? (state.pending ?? state.displayed) : null;
  const shownId = shown?.type === 'snapshot' ? shown.id : null;
  // The version the editor shows now (not one still loading), for the live region.
  const displayed = state.mode === 'versions' && state.displayed.type === 'snapshot' ? rows.find((r) => r.id === (state.displayed as { id: string }).id) : undefined;

  /** Shows version `id`, compared with the one before it when `compare` (loading older ones if needed). */
  const show = async (id: string, compare: boolean) => {
    let list = versioning.store.state.mode === 'versions' ? (versioning.store.state.history.data ?? []) : [];
    let i = list.findIndex((r) => r.id === id);
    if (compare && i === list.length - 1 && versioning.store.state.mode === 'versions' && versioning.store.state.nextCursor !== undefined) {
      await versioning.loadMore();
      list = versioning.store.state.mode === 'versions' ? (versioning.store.state.history.data ?? []) : [];
      i = list.findIndex((r) => r.id === id);
    }
    const older = compare && i >= 0 ? list[i + 1]?.id : undefined;
    if (older === undefined) diff.clear();
    const r = await versioning.select({ type: 'snapshot', id }, older !== undefined ? { compareTo: older } : undefined);
    if (r.status === 'error') toast(failureText(r.error, m));
  };

  const toggleChanges = () => {
    const next = !showChanges;
    setShowChanges(next);
    if (shownId) void show(shownId, next);
  };

  const restore = async (id: string) => {
    setRestoring(true);
    const r = await versioning.restore(id);
    setRestoring(false);
    setConfirm(null);
    if (r.status === 'done') close.current();
    else if (r.status === 'error') toast(failureText(r.error, m));
  };

  const host = document.querySelector<HTMLElement>('[data-testid="main"]') ?? document.body;
  return createPortal(
    <Panel
      ref={panel}
      className="history-panel"
      aria-label={m.history.title}
      tabIndex={-1}
      data-testid="history-panel"
      {...phonePanelAttrs(phone)}
      // Not a modal, but ⌘P / ⌘K open no search over a version being looked at (shell/shortcuts.ts).
      data-search-blocks=""
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !confirm) {
          e.stopPropagation();
          close.current();
        } else if (phone) wrapTab(e, panel.current);
      }}
    >
      <header className="history-head">
        <h2 className="history-title">{m.history.title}</h2>
        <button type="button" className="icon-button" aria-label={m.history.close} title={m.history.close} onClick={() => close.current()}>
          <X size={18} />
        </button>
      </header>
      <label className="history-toggle">
        <input type="checkbox" checked={showChanges} onChange={toggleChanges} />
        <span>{m.history.showChanges}</span>
      </label>
      <div className="history-list-wrap" aria-busy={versions?.status === 'pending' || undefined}>
        {versions?.status === 'success' && rows.length === 0 && <p className="history-empty">{m.history.empty}</p>}
        <HistoryList
          items={rows.map((row) => ({
            id: row.id,
            at: row.createdAt,
            names: ((row.metadata as HistoryMeta | undefined)?.actors ?? []).map((a) => a.name).filter(Boolean).join(', '),
            restoredFrom: row.restoredFrom?.createdAt ?? null,
          }))}
          selected={shownId}
          hasMore={nextCursor !== undefined}
          onLoadMore={() => void versioning.loadMore()}
          onSelect={(id) => void show(id, showChanges)}
        />
      </div>
      <div className="ern-visually-hidden" role="status" aria-live="polite" data-testid="history-status">
        {displayed ? fillParams(m.history.showing, { date: formatDate(displayed.createdAt, DATE) }) : ''}
      </div>
      {shownId && (
        <footer className="history-foot">
          <button type="button" className="primary-button" disabled={restoring} onClick={() => setConfirm(shownId)}>
            {m.history.restore}
          </button>
        </footer>
      )}
      {confirm && (
        <RestoreConfirm text={m.history.confirmText} busy={restoring} onCancel={() => setConfirm(null)} onConfirm={() => void restore(confirm)} />
      )}
    </Panel>,
    host,
  );
}

/** One version in a history list: its time, who edited, and the version it restored, if any. */
export type HistoryItem = { id: string; at: number; names: string; restoredFrom: number | null };

/**
 * The versions, newest first (a page's and a database's panel share it): each a button with its
 * date, a restore's source date and the editors' names; the arrows move between them; older ones
 * load as the end of the list comes into view.
 */
export function HistoryList(props: { items: HistoryItem[]; selected: string | null; hasMore: boolean; onLoadMore(): void; onSelect(id: string): void }) {
  const m = useT();
  const more = useRef<HTMLDivElement>(null);
  const load = useRef(props.onLoadMore);
  load.current = props.onLoadMore;
  useEffect(() => {
    const el = more.current;
    if (!el || !props.hasMore || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) load.current();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [props.hasMore, props.items.length]);
  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.history-row')];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const to = buttons[Math.max(0, Math.min(buttons.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (!to) return;
    e.preventDefault();
    to.focus();
  };
  return (
    <>
      {props.items.length > 0 && (
        <ul className="history-list" aria-label={m.history.versions} onKeyDown={onListKey}>
          {props.items.map((row) => {
            const selected = row.id === props.selected;
            return (
              <li key={row.id}>
                <button type="button" className={`history-row${selected ? ' selected' : ''}`} aria-current={selected ? 'true' : undefined} onClick={() => props.onSelect(row.id)}>
                  <span className="history-date">{formatDate(row.at, DATE)}</span>
                  {row.restoredFrom !== null && <span className="history-restored">{fillParams(m.history.restoredFrom, { date: formatDate(row.restoredFrom, DATE) })}</span>}
                  {row.names && <span className="history-names">{row.names}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {props.hasMore && <div ref={more} className="history-more" />}
    </>
  );
}

/** "Sürümü geri yükle?": the question, "Vazgeç" and "Geri yükle"; a refusal stays in the window. */
export function RestoreConfirm(props: { text: string; busy: boolean; error?: string | null; onCancel(): void; onConfirm(): void }) {
  const m = useT();
  return (
    <Modal label={m.history.confirm} onClose={() => !props.busy && props.onCancel()} className="narrow">
      <div className="modal-body">
        <p className="modal-text">{props.text}</p>
        {props.error && (
          <p className="form-error history-error" role="alert">
            {props.error}
          </p>
        )}
        <div className="history-confirm-actions">
          <button type="button" className="secondary-button" disabled={props.busy} onClick={props.onCancel}>
            {m.history.cancel}
          </button>
          <button type="button" className="primary-button" disabled={props.busy} onClick={props.onConfirm}>
            {m.history.restore}
          </button>
        </div>
      </div>
    </Modal>
  );
}
