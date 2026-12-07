import { ChevronDown, ChevronUp, Ellipsis, LayoutTemplate, Link, Maximize2, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { currentPlatform } from '../../editor/shortcuts';
import { useT } from '../../i18n';
import { useCommentsOpen, usePageState } from '../../page/page-state';
import { NotFoundView } from '../../page/StateViews';
import { PageView } from '../../page/PageView';
import { navigate } from '../../router';
import { copyLink } from '../../shell/actions';
import { CommentsButton } from '../../shell/Topbar';
import { COMMENTS_PANEL_WIDTH } from '../../comments/comment-state';
import { loadOffTree, useOffTreePage } from '../../shell/off-tree';
import { claim, inLaterLayer, tabbables } from '../../ui/layers';
import { tabWrap } from '../../ui/menu-keys';
import { useIsPhone } from '../../ui/viewport';
import { MenuDivider, MenuItem, Popover } from '../../ui/Popover';
import type { DbState, DbStore } from '../db-store';
import { RowLayoutEditor } from '../RowLayoutEditor';
import { anyRight, RowActionItems, rowRights } from '../RowActions';
import {
  closePeek,
  focusAfterArrow,
  MIN_PEEK,
  movePeek,
  neighbours,
  nextRow,
  peekKeys,
  peekMode,
  peekOnTop,
  peekStepOver,
  rowControl,
  rowOrder,
  peekWidth,
  savedPeekWidth,
  savePeekWidth,
  sidePeekBeside,
  usePeekSource,
  type Mode,
} from './peek-nav';
import './peek.css';

// A database row opened over its view (Plan 5 Task 9, parity "Sayfa açma biçimi"): `?peek=<row>` in
// the address. The view's `open_in` says how: `side`, a panel on the right half of the window (at
// least 480 px, resizable, its width kept in this browser), or `center`, a window over the page.
// The header: "Tam sayfa olarak aç", the previous and next row of the view (⌘⇧K / ⌘⇧J, F28, or a
// second chord, peek-nav.ts; at the end of the loaded rows the next page loads first), "⋯" and "Kapat". The body is the row page
// (PageView: properties, then the body editor). Escape closes it through the layers (a menu open
// in it closes first, F20); Back closes it too (opening pushed the address, peek-nav.ts).
// Plan 6 Task 5 (F27): "Yorumlar" in the header opens the row's comments panel; the row's editor
// draws it into the peek's place for it (`data-comments-host`): left of a side peek, over the right
// of a center one (whose page then moves aside).

/** The store's state, or null without a store. */
function useMaybeDbState(store: DbStore | null): DbState | null {
  const subscribe = useCallback((l: () => void) => (store ? store.subscribe(l) : () => {}), [store]);
  return useSyncExternalStore(subscribe, () => store?.getState() ?? null, () => null);
}


const editable = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');

export function Peek({ pageId, view, rowId }: { pageId: string; view: string | null; rowId: string }) {
  const m = useT();
  const mp = m.database.peek;
  const source = usePeekSource(rowId);
  const state = useMaybeDbState(source?.store ?? null);
  const open = source?.mode() ?? 'side';
  const phone = useIsPhone();
  const mode: Mode = peekMode(open, phone);
  const entry = useOffTreePage(rowId);
  const row = entry.page;
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState<HTMLElement | null>(null);
  const [layout, setLayout] = useState(false);
  const platform = currentPlatform();

  const order = state && source ? rowOrder(source.store) : [];
  const { prev, next } = neighbours(order, rowId);
  const canNext = !!next || (!!state?.hasMore && order.includes(rowId));
  const close = useCallback(() => closePeek(pageId, view), [pageId, view]);

  // A row moved out of its database (or into another) by anyone (Plan 7 Task 4b) is no row of this
  // view: its peek closes. The row leaving the view's rows reads it again (one read, not one per
  // database change); a peek whose row was in another database (a relation's) closes only if it moves.
  const inView = !!state?.rows.some((r) => r.id === rowId);
  const wasInView = useRef(false);
  useEffect(() => {
    if (inView) wasInView.current = true;
    else if (wasInView.current) {
      wasInView.current = false;
      void loadOffTree(rowId, true);
    }
  }, [inView, rowId]);
  const firstDb = useRef<{ row: string; db: string | null } | null>(null);
  useEffect(() => {
    if (!row || row.id !== rowId) return;
    const db = row.kind === 'row' ? row.parent_id : null;
    if (firstDb.current?.row !== rowId) firstDb.current = { row: rowId, db };
    else if (firstDb.current.db !== null && db !== firstDb.current.db) close();
  }, [row, rowId, close]);

  /** One row up or down the view; at the end of the loaded rows the next page loads first. */
  const step = useCallback(
    async (dir: -1 | 1) => {
      const store = source?.store;
      if (!store) return;
      // At the end of the rows held the next page loads first (nextRow).
      const to = dir < 0 ? neighbours(rowOrder(store), rowId).prev : await nextRow(store, rowId);
      if (to) movePeek(pageId, view, to);
    },
    [source, rowId, pageId, view],
  );

  // The keys while the peek is open: the previous and next row anywhere on the page; Escape when no later layer (a menu) holds it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = ref.current;
      // Only while no later layer (the quick find, a menu) is over the peek, as Escape and Tab.
      const s = peekStepOver(e, platform, el);
      if (s !== 0) {
        e.preventDefault();
        void step(s);
        return;
      }
      if (e.key !== 'Escape' || e.defaultPrevented || !el || !peekOnTop(el)) return;
      // A field closed by this Escape (a cell's editor) is gone already: the Escape was its.
      if (e.target instanceof Node && !e.target.isConnected) return;
      if (!claim(e)) return;
      // Typing in the peek: the first Escape leaves the field, the next one closes.
      if (editable(e.target) && el.contains(e.target as Node)) return void (e.target as HTMLElement).blur();
      close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [platform, step, close]);

  // Focus moves into the peek when it opens (and to its new row when it moves), and goes back when
  // it closes: to the row last shown when the view draws it (review M6), else where it was.
  const shownRow = useRef(rowId);
  shownRow.current = rowId;
  // The view the row was walked in: focus goes back inside it (two blocks of one database, re-review N4).
  const shownIn = useRef(source);
  shownIn.current = source;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const first = shownRow.current;
    ref.current?.querySelector<HTMLElement>('[role="dialog"]')?.focus();
    return () => {
      const last = shownRow.current;
      const root = shownIn.current?.root?.() ?? null;
      const to = last !== first ? rowControl(last, root?.isConnected ? root : document) : null;
      if (to) to.focus();
      else if (before?.isConnected) before.focus();
    };
  }, []);
  useEffect(() => {
    const panel = ref.current?.querySelector<HTMLElement>('[role="dialog"]');
    if (panel && !panel.contains(document.activeElement)) panel.focus();
  }, [rowId]);
  // An arrow pressed at the first or last row turns disabled and the browser drops its focus to the
  // page: the panel takes it instead (review m9). `arrowed`: the row shown when an arrow was pressed,
  // watched until that press has played out (focusAfterArrow; a next page loading keeps it, N1).
  const arrowed = useRef<string | null>(null);
  useEffect(() => {
    if (arrowed.current === null) return;
    const el = document.activeElement;
    const lost = el === document.body || el === null || (el instanceof HTMLButtonElement && el.disabled);
    const out = focusAfterArrow(arrowed.current, rowId, lost ? 'lost' : 'kept');
    if (out.panel) ref.current?.querySelector<HTMLElement>('[role="dialog"]')?.focus();
    if (!out.watching) arrowed.current = null;
  });

  // The side panel's width: kept in this browser, at least MIN_PEEK, following the window.
  const [saved, setSaved] = useState(() => savedPeekWidth());
  const [winWidth, setWinWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWinWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const commentsOpen = useCommentsOpen(rowId);
  const width = peekWidth(saved, winWidth);
  // With its comments panel beside it, a side peek gives up the panel's width when both would not
  // fit in the page area (the panel never starts off the left edge), or takes the panel inside
  // (review round 1, finding 5). The area is the frame's parent (the page area, `.main`).
  // Followed with one ResizeObserver on that container (a window resize, the sidebar opening,
  // closing or being dragged; review round 2), made again only when the peek moves to another container.
  const [area, setArea] = useState(0);
  const container = ref.current?.parentElement ?? null;
  useEffect(() => {
    const el = ref.current?.parentElement;
    const read = () => setArea(el?.clientWidth ?? window.innerWidth);
    read();
    if (!el || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read);
      return () => window.removeEventListener('resize', read);
    }
    const sizes = new ResizeObserver(read);
    sizes.observe(el);
    return () => sizes.disconnect();
  }, [container, mode]);
  const beside = sidePeekBeside(width, area || winWidth, commentsOpen && mode === 'side', COMMENTS_PANEL_WIDTH);
  const resizeTo = (px: number, keep: boolean) => {
    const w = peekWidth(Math.max(MIN_PEEK, px), winWidth);
    setSaved(w);
    if (keep) savePeekWidth(w);
  };
  const onResizeDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const right = ref.current?.getBoundingClientRect().right ?? window.innerWidth;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const onMove = (ev: PointerEvent) => resizeTo(right - ev.clientX, false);
    const onUp = (ev: PointerEvent) => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      resizeTo(right - ev.clientX, true);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
  };
  const onResizeKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const d = e.key === 'ArrowLeft' ? 32 : e.key === 'ArrowRight' ? -32 : 0;
    if (!d) return;
    e.preventDefault();
    // From the width shown (narrowed beside the comments panel), as the separator says (review round 2).
    resizeTo(beside.width + d, true);
  };

  // The center peek keeps Tab inside it (it is aria-modal, as Modal).
  const onDialogKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (mode !== 'center' || e.key !== 'Tab' || !ref.current || !peekOnTop(ref.current)) return;
    const dialog = e.currentTarget;
    const controls = tabbables(dialog);
    const to = tabWrap(e.shiftKey, controls.indexOf(document.activeElement as HTMLElement), controls.length);
    if (to === null) return;
    e.preventDefault();
    (to < 0 ? dialog : controls[to]!).focus();
  };

  const info = state?.info ?? null;
  // The database's lock as this tab knows it first (its own lock change shows at once, review m3).
  const dbLocked = usePageState(info?.id ?? null).detail?.locked ?? !!info?.locked;
  const canLayout = !!info && (info.level === 'edit' || info.level === 'full') && !dbLocked && source?.store.dbId === row?.parent_id;
  const title = row?.title || m.untitled;
  // "Çoğalt" and "Sil" (P5-R83 I3): the row's own rights, and adding rows to its live database.
  const dbLive = !!info && !info.trashed && source?.store.dbId === row?.parent_id;
  const rights = row
    ? rowRights(row, { writable: !row.trashed_at && (!info || dbLive), canAddRows: info ? dbLive && ['edit_content', 'edit', 'full'].includes(info.level) : false })
    : { trash: false, duplicate: false };
  const prevKeys = peekKeys(platform, -1, mp.keysOr);
  const nextKeys = peekKeys(platform, 1, mp.keysOr);

  const header = (
    <header className="peek-header">
      <button type="button" className="icon-button" aria-label={mp.openFull} title={mp.openFull} data-testid="peek-full" onClick={() => navigate(`/p/${rowId}`)}>
        <Maximize2 size={16} aria-hidden />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={mp.prev}
        title={`${mp.prev} (${prevKeys.shown})`}
        aria-keyshortcuts={prevKeys.aria}
        disabled={!prev}
        data-testid="peek-prev"
        onClick={() => ((arrowed.current = rowId), void step(-1))}
      >
        <ChevronUp size={16} aria-hidden />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={mp.next}
        title={`${mp.next} (${nextKeys.shown})`}
        aria-keyshortcuts={nextKeys.aria}
        disabled={!canNext}
        data-testid="peek-next"
        onClick={() => ((arrowed.current = rowId), void step(1))}
      >
        <ChevronDown size={16} aria-hidden />
      </button>
      <span className="peek-spacer" />
      {row && row.kind !== 'database' && <CommentsButton pageId={rowId} testId="peek-comments" />}
      <button
        type="button"
        className="icon-button"
        aria-label={mp.more}
        title={mp.more}
        aria-haspopup="menu"
        aria-expanded={!!more}
        data-testid="peek-more"
        onClick={(e) => setMore(more ? null : e.currentTarget)}
      >
        <Ellipsis size={16} aria-hidden />
      </button>
      <button type="button" className="icon-button" aria-label={mp.close} title={mp.close} data-testid="peek-close" onClick={close}>
        <X size={16} aria-hidden />
      </button>
    </header>
  );

  const body = row ? <PageView key={row.id} page={row} embedded /> : entry.status === 'missing' ? <NotFoundView /> : <div className="peek-loading" aria-busy="true" />;
  const panel = (
    <div
      role="dialog"
      aria-modal={mode === 'center' ? 'true' : undefined}
      // The quick find opens over the peek (shell/shortcuts.ts, searchBlocked).
      data-search-over=""
      aria-label={mp.label(title)}
      tabIndex={-1}
      className={`peek peek-${mode}${phone ? ' peek-phone' : ''}`}
      data-testid="peek"
      data-mode={mode}
      data-row={rowId}
      data-comments={commentsOpen ? (beside.inside ? 'inside' : 'open') : undefined}
      style={mode === 'side' ? { width: beside.width } : undefined}
      onKeyDown={onDialogKey}
    >
      {mode === 'side' && (
        <div
          className="peek-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label={mp.resize}
          aria-valuemin={MIN_PEEK}
          aria-valuemax={Math.max(MIN_PEEK, winWidth - 240)}
          aria-valuenow={beside.width}
          tabIndex={0}
          data-testid="peek-resize"
          onPointerDown={onResizeDown}
          onKeyDown={onResizeKey}
        />
      )}
      {header}
      <div className="peek-body">{body}</div>
      <div className="peek-comments-host" data-comments-host={rowId} />
      {more && (
        <Popover anchor={more} onClose={() => setMore(null)} role="menu" label={mp.more} placement="bottom-end" width={240}>
          <MenuItem icon={<Link size={16} />} label={mp.copyLink} onSelect={() => (setMore(null), void copyLink(rowId))} />
          {canLayout && <MenuItem icon={<LayoutTemplate size={16} />} label={m.database.settings.layout} onSelect={() => (setMore(null), setLayout(true))} />}
          {row && anyRight(rights) && (
            <>
              <MenuDivider />
              <RowActionItems
                row={{ id: row.id, title: row.title, level: row.level, locked: row.locked }}
                rights={rights}
                store={source?.store}
                onDone={() => setMore(null)}
                // The copy shows in the peek, as the page menu's "Çoğalt" opens it; a row in the trash closes it.
                onDuplicated={(copy) => movePeek(pageId, view, copy)}
                onTrashed={close}
              />
            </>
          )}
        </Popover>
      )}
      {layout && info && <RowLayoutEditor dbId={info.id} schema={info.schema} layout={info.layout} onClose={() => setLayout(false)} />}
    </div>
  );

  if (mode === 'center') {
    return createPortal(
      <div
        ref={ref}
        data-layer=""
        className="peek-backdrop"
        data-testid="peek-backdrop"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget && ref.current && !inLaterLayer(ref.current, e.target)) close();
        }}
      >
        {panel}
      </div>,
      document.body,
    );
  }
  return (
    <div ref={ref} data-layer="" className="peek-side-frame">
      {panel}
    </div>
  );
}
