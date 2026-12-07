import { CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { useExtension, useExtensionState, useThreads } from '@blocknote/react';
import { X } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { AnyEditor } from '../editor/actions';
import { useT } from '../i18n';
import { blockContentOf, blockLabel, InEditorUi } from './BlockComments';
import { commentPage, useCommentPage } from './comment-state';
import { CommentThread } from './CommentThread';
import { useThreadFocus } from './NewThread';
import { tabbables } from '../ui/layers';
import { useOverlayHistory } from '../ui/overlay-history';
import { panelTag, phonePanelAttrs } from '../ui/phone-panel';
import { tabWrap } from '../ui/menu-keys';
import { useIsPhone } from '../ui/viewport';
import { filterThreads, isOrphaned, orderThreads, threadAuthors, type OrderContext } from './panel-model';

// The comments panel (Plan 6 Task 5, parity "Yorumlar paneli"): a column at the right of the page,
// 400 px, opened by the topbar's (or the peek's) "Yorumlar". Every thread of the page: page
// discussions, property comments, text and block comments, in the order of panel-model.ts, under
// "Açık" or "Çözülmüş", for everyone or one author ("Kişi"). Each thread is BlockNote's `Thread`
// (CommentThread.tsx) under a quote line (the commented text as it was saved, the block's kind,
// the property's name); a thread whose text, block or property is gone is grouped under "Bağlamı
// silinmiş" with its saved quote. A click (or Tab: every thread is a tab stop, also for a reader who
// cannot comment) selects the thread and scrolls the page to what it is on. The page's editor draws
// it: into `.main` beside the page, or into the peek (the peek keeps a place for it).
// On a phone (≤ 767 px) it is a full-screen modal sheet (comments.css): a dialog layer that keeps Tab inside, closes on Escape and
// its close button, and gives focus back to what opened it.

/**
 * Where the blocks of block threads are (review round 1, finding 2): only those blocks, looked up
 * in the drawn page (not a walk of the whole document on every keystroke): each one's start
 * (ProseMirror position) and its kind. A block that is not drawn is gone.
 */
export function blockThreadPlaces(editor: AnyEditor, body: HTMLElement | null, blockIds: Iterable<string>): Map<string, { pos: number; type: string }> {
  const out = new Map<string, { pos: number; type: string }>();
  const view = editor.prosemirrorView;
  if (!view || !body) return out;
  for (const id of blockIds) {
    if (out.has(id)) continue;
    const el = body.querySelector<HTMLElement>(`.bn-block[data-id="${CSS.escape(id)}"]`);
    if (!el) continue;
    try {
      out.set(id, { pos: view.posAtDOM(el, 0), type: el.querySelector('.bn-block-content')?.getAttribute('data-content-type') ?? '' });
    } catch {
      // not in the document any more
    }
  }
  return out;
}

/**
 * A number that changes after the editor's document did, at most once an animation frame: a block
 * deleted with no commented text on the page moves no thread position, yet its threads lose their
 * place. The cards are memoised, so a change redraws the panel's list, not every thread.
 */
function useDocTick(editor: AnyEditor): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let frame = 0;
    const off = editor.onChange(() => {
      if (!frame) frame = requestAnimationFrame(() => ((frame = 0), setTick((t) => t + 1)));
    });
    return () => {
      cancelAnimationFrame(frame);
      off?.();
    };
  }, [editor]);
  return tick;
}

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const scrollTo = (el: Element | null | undefined) => el?.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });

/**
 * Scrolls the page to what thread `t` is on: its text, its block, the page discussion, the property.
 * A thread that lost its context scrolls nowhere.
 */
export function revealAnchor(editor: AnyEditor, body: HTMLElement | null, pageId: string, t: ThreadData, positions: Map<string, { from: number; to: number }>) {
  const meta = t.metadata as { anchor?: string; block?: string; property?: string };
  if (meta.anchor === 'page') return scrollTo(commentPage(pageId).discussion?.querySelector('[data-testid="page-discussion"]'));
  if (meta.anchor === 'property') return scrollTo(meta.property ? commentPage(pageId).properties.get(meta.property)?.el.parentElement : null);
  if (meta.anchor === 'block') return scrollTo(meta.block ? blockContentOf(body, meta.block) : null);
  const at = positions.get(t.id);
  const view = editor.prosemirrorView;
  if (!at || !view) return;
  try {
    const node = view.domAtPos(at.from).node;
    scrollTo(node instanceof Element ? node : node.parentElement);
  } catch {
    // the position is gone with the text
  }
}

type Status = 'open' | 'resolved';

export function CommentsPanel({ pageId, editor, body, host, onClose }: { pageId: string; editor: AnyEditor; body: HTMLElement | null; host: HTMLElement; onClose: () => void }) {
  useOverlayHistory(true, onClose); // phone: full screen, Back closes it
  const m = useT();
  const phone = useIsPhone();
  const Panel = panelTag(phone);
  const mp = m.commentsPanel;
  const ext = useExtension(CommentsExtension);
  const threads = useThreads();
  const positions = useExtensionState(CommentsExtension, { selector: (s) => s.threadPositions }) as Map<string, { from: number; to: number }>;
  const selected = useExtensionState(CommentsExtension, { selector: (s) => s.selectedThreadId });
  const { schema } = useCommentPage(pageId);
  const [status, setStatus] = useState<Status>('open');
  const [author, setAuthor] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null);

  // Derived once per change of the threads or of the document (positions): no walk of the whole
  // document, set lookups only (review round 1, finding 2).
  const all = useMemo(() => [...threads.values()], [threads]);
  const blockIds = useMemo(
    () => all.flatMap((t) => ((t.metadata as { anchor?: string; block?: string }).anchor === 'block' ? [(t.metadata as { block?: string }).block ?? ''] : [])),
    [all],
  );
  const tick = useDocTick(editor);
  const blocks = useMemo(() => blockThreadPlaces(editor, body, blockIds), [editor, body, blockIds, positions, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const ctx = useMemo<OrderContext>(() => {
    const at = new Map<string, number>();
    for (const t of all) {
      const meta = t.metadata as { anchor?: string; block?: string };
      const text = positions.get(t.id);
      if (meta.anchor === 'block') {
        const place = meta.block ? blocks.get(meta.block) : undefined;
        if (place) at.set(t.id, place.pos);
      } else if (text) at.set(t.id, text.from);
    }
    const order = [...blocks].sort((a, b) => a[1].pos - b[1].pos).map(([id]) => id);
    return { positions: at, blockOrder: order, schemaOrder: schema?.map((p) => p.id) ?? [] };
  }, [all, positions, blocks, schema]);
  const authors = useMemo(() => threadAuthors(all), [all]);
  const { live, orphans, count } = useMemo(() => {
    const shown = orderThreads(filterThreads(all, { status, author }), ctx);
    const orphaned = new Set(shown.filter((t) => isOrphaned(t, ctx)).map((t) => t.id));
    return { live: shown.filter((t) => !orphaned.has(t.id)), orphans: shown.filter((t) => orphaned.has(t.id)), count: shown.length };
  }, [all, status, author, ctx]);

  // Focus comes into the panel when it opens, and goes back where it was when it closes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const el = panel.current;
    el?.focus();
    return () => {
      const now = document.activeElement;
      if (before?.isConnected && (!now || now === document.body || el?.contains(now))) before.focus();
    };
  }, []);

  // A thread selected anywhere (the text, the address, a margin thread) is shown here: its tab, and
  // in view. Only when the selection changes: resolving the selected thread does not switch tabs.
  useEffect(() => {
    if (!selected) return;
    const t = threads.get(selected);
    if (!t || t.deletedAt) return;
    setStatus(t.resolved ? 'resolved' : 'open');
    if (author !== null && !t.comments.some((c) => c.userId === author)) setAuthor(null);
    requestAnimationFrame(() =>
      panel.current?.querySelector(`[data-testid="comments-panel-thread"][data-thread-id="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: 'nearest' }),
    );
  }, [selected]); // eslint-disable-line react-hooks/exhaustive-deps

  const reveal = (t: ThreadData) => revealAnchor(editor, body, pageId, t, ext.store.state.threadPositions);
  const focus = useThreadFocus(reveal);
  // A click on the quote line selects the thread, as focus in it does (stable: the cards are memoised).
  const latest = useRef({ ext, reveal });
  latest.current = { ext, reveal };
  const pick = useCallback((t: ThreadData) => {
    const { ext: e, reveal: r } = latest.current;
    if (e.store.state.selectedThreadId !== t.id) e.selectThread(t.id, false);
    r(t);
  }, []);
  const quoteOf = (t: ThreadData): string => {
    const meta = t.metadata as { anchor?: string; quote?: string; block?: string; property?: string };
    if (meta.anchor === 'text') return meta.quote ? `“${meta.quote}”` : '';
    if (meta.anchor === 'block') {
      const type = meta.block ? blocks.get(meta.block)?.type : undefined;
      return type ? blockLabel(m, type) : '';
    }
    if (meta.anchor === 'property') return schema?.find((p) => p.id === meta.property)?.name ?? '';
    return '';
  };
  const item = (t: ThreadData, orphaned: boolean) => {
    const handlers = focus(t);
    return (
      <PanelCard key={t.id} thread={t} selected={selected === t.id} orphaned={orphaned} quote={quoteOf(t)} onPick={pick} onFocus={handlers.onFocus} onBlur={handlers.onBlur} />
    );
  };

  const onKey = (e: KeyboardEvent) => {
    // On a phone the panel is a modal dialog: Tab wraps inside it (a layer opened from it, a sheet, handles its own keys).
    if (phone && e.key === 'Tab' && !e.defaultPrevented && panel.current?.contains(e.target as Node)) {
      const controls = tabbables(panel.current);
      const to = tabWrap(e.shiftKey, controls.indexOf(document.activeElement as HTMLElement), controls.length);
      if (to !== null) {
        e.preventDefault();
        (to < 0 ? panel.current : controls[to]!).focus();
      }
      return;
    }
    // Escape closes the panel from the panel itself, its header and tools, or a focused thread card;
    // inside a thread (writing, a menu, the emoji picker) the Escape is theirs.
    const target = e.target as HTMLElement;
    const own = target === e.currentTarget || !!target.closest('.comments-panel-head, .comments-panel-tools') || target.classList.contains('bn-thread');
    if (e.key !== 'Escape' || !own || e.defaultPrevented) return;
    e.stopPropagation();
    onClose();
  };

  return createPortal(
    <Panel ref={panel} className="comments-panel" aria-label={mp.title} tabIndex={-1} data-testid="comments-panel" onKeyDown={onKey} {...phonePanelAttrs(phone)}>
      <header className="comments-panel-head">
        <h2 className="comments-panel-title">{mp.title}</h2>
        <button type="button" className="icon-button" aria-label={mp.close} title={mp.close} data-testid="comments-panel-close" onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>
      <div className="comments-panel-tools">
        <div className="comments-panel-tabs" role="group" aria-label={mp.status}>
          {(['open', 'resolved'] as const).map((s) => (
            <button key={s} type="button" className="comments-panel-tab" aria-pressed={status === s} data-testid={`comments-tab-${s}`} onClick={() => setStatus(s)}>
              {s === 'open' ? mp.open : mp.resolved}
            </button>
          ))}
        </div>
        <label className="comments-panel-person">
          <span>{mp.person}</span>
          <select className="text-input" value={author ?? ''} data-testid="comments-person" onChange={(e) => setAuthor(e.currentTarget.value || null)}>
            <option value="">{mp.everyone}</option>
            {authors.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name || m.comments.someone}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="comments-panel-list">
        <InEditorUi>
          {count === 0 ? (
            <p className="comments-panel-empty" data-testid="comments-panel-empty">
              {status === 'open' ? mp.noOpen : mp.noResolved}
            </p>
          ) : (
            <>
              {live.length > 0 && <ul className="comments-panel-threads">{live.map((t) => item(t, false))}</ul>}
              {orphans.length > 0 && (
                <section className="comments-panel-orphans" aria-label={mp.contextDeleted} data-testid="comments-panel-orphans">
                  <h3 className="comments-panel-group">{mp.contextDeleted}</h3>
                  <ul className="comments-panel-threads">{orphans.map((t) => item(t, true))}</ul>
                </section>
              )}
            </>
          )}
        </InEditorUi>
      </div>
    </Panel>,
    host,
  );
}

/** One listed thread under its quote line; drawn again only when its thread, selection, quote or group changes. */
const PanelCard = memo(function PanelCard(props: {
  thread: ThreadData;
  selected: boolean;
  orphaned: boolean;
  quote: string;
  onPick: (t: ThreadData) => void;
  onFocus: (e: FocusEvent) => void;
  onBlur: (e: FocusEvent) => void;
}) {
  const { thread, selected, orphaned, quote, onPick } = props;
  return (
    <li
      className="comments-panel-item"
      data-testid="comments-panel-thread"
      data-thread-id={thread.id}
      data-selected={selected ? 'true' : 'false'}
      onClick={(e) => {
        // A click on the quote line (or anywhere not inside the thread's own controls) selects it, as Tab does.
        if ((e.target as Element).closest('.bn-thread, .ern-thread-bar')) return;
        onPick(thread);
      }}
    >
      {quote && (
        <div className="comments-panel-quote" data-testid="comments-panel-quote">
          {quote}
        </div>
      )}
      <CommentThread thread={thread} selected={selected} orphaned={orphaned} tabIndex={0} onFocus={props.onFocus} onBlur={props.onBlur} />
    </li>
  );
});
