import { CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { useExtension, useExtensionState, useThreads } from '@blocknote/react';
import { MessageSquare } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AnyEditor } from '../editor/actions';
import { useT } from '../i18n';
import { blockContentOf, blockLabel, useLayoutTick } from './BlockComments';
import { setMarginShown } from './comment-state';
import { CommentThread } from './CommentThread';
import { useThreadFocus } from './PageDiscussion';
import { isReactionThread } from './panel-model';

// Inline comments beside the text (Plan 6 Task 5, "Satır içi yorumlar"). With "Metnin yanında"
// (`comments_inline = 'margin'`, the default) and a page area at least MARGIN_MIN_AREA wide, the
// open text and block threads sit in a column at the right of the text, each at its mark's (or
// block's) height; one that would overlap the one above is pushed down. The page's text moves left
// to make room (`data-comment-margin` on the page frame) while it has such a thread. With "Yalnız simge", a narrower page, or
// the comments panel open, a bubble with the count of its open text threads sits at the right of
// each block that has some (past the block's own badge, BlockComments.tsx); a click opens the
// floating thread (or shows it in the panel), the next click the block's next thread.

/** The page area from which threads sit beside the text (O). */
export const MARGIN_MIN_AREA = 1180;
/** The margin column's width and its gap to the text. */
const MARGIN_WIDTH = 260;
const MARGIN_GAP = 32;
/** Room kept between two margin threads. */
const STACK_GAP = 8;
/** A block's badge (its block threads) sits where a bubble would: the bubble goes past it. */
const BADGE_ROOM = 56;

type Item = { id: string; top: number };
type Bubble = { blockId: string; ids: string[]; label: string; top: number; left: number };
type Meta = { anchor?: string; block?: string };

const isOpen = (t: ThreadData) => !t.resolved && !t.deletedAt && !isReactionThread(t);
/** A text or block thread: the ones the margin shows. */
const inMargin = (t: ThreadData) => (t.metadata as Meta).anchor === 'text' || (t.metadata as Meta).anchor === 'block';

/** The page area's width (the page's scroll box), followed as the window or a side panel changes it. */
function useAreaWidth(frame: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const area = frame?.closest<HTMLElement>('.page-scroll');
    if (!area) return;
    const read = () => setWidth(area.clientWidth);
    read();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
    ro?.observe(area);
    window.addEventListener('resize', read);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', read);
    };
  }, [frame]);
  return width;
}

export function CommentMargin(props: { pageId: string; editor: AnyEditor; body: HTMLElement | null; frame: HTMLElement | null; mode: 'margin' | 'minimal'; panelOpen: boolean }) {
  const { pageId, editor, body, frame, mode, panelOpen } = props;
  const area = useAreaWidth(frame);
  const threads = useThreads();
  const positions = useExtensionState(CommentsExtension, { selector: (s) => s.threadPositions }) as Map<string, { from: number; to: number }>;
  // A text thread whose text is gone has no place beside it (the panel lists it).
  const any = useMemo(
    () => [...threads.values()].some((t) => isOpen(t) && inMargin(t) && ((t.metadata as Meta).anchor === 'block' || positions.has(t.id))),
    [threads, positions],
  );
  const margin = mode === 'margin' && area >= MARGIN_MIN_AREA && !panelOpen && any;

  // The page frame makes room for the column; the editor stops using the floating thread meanwhile.
  useEffect(() => {
    const pageFrame = frame?.closest<HTMLElement>('.page-frame');
    if (margin) pageFrame?.setAttribute('data-comment-margin', 'true');
    else pageFrame?.removeAttribute('data-comment-margin');
    setMarginShown(pageId, margin);
    return () => {
      pageFrame?.removeAttribute('data-comment-margin');
      setMarginShown(pageId, false);
    };
  }, [margin, frame, pageId]);

  return margin ? <MarginColumn editor={editor} body={body} frame={frame} /> : <Bubbles editor={editor} body={body} />;
}

function MarginColumn({ editor, body, frame }: { editor: AnyEditor; body: HTMLElement | null; frame: HTMLElement | null }) {
  const threads = useThreads();
  const positions = useExtensionState(CommentsExtension, { selector: (s) => s.threadPositions }) as Map<string, { from: number; to: number }>;
  const selected = useExtensionState(CommentsExtension, { selector: (s) => s.selectedThreadId });
  const focus = useThreadFocus();
  const layer = useRef<HTMLDivElement>(null);
  const shown = useRef(new Map<string, HTMLDivElement>());
  const [items, setItems] = useState<Item[]>([]);
  const [column, setColumn] = useState<{ left: number; width: number } | null>(null);
  // A thread growing (its reply box opening, a reply arriving) moves the ones below it.
  const [heights, setHeights] = useState(0);
  const sizes = useMemo(() => (typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => setHeights((h) => h + 1))), []);
  useEffect(() => () => sizes?.disconnect(), [sizes]);

  const list = useMemo(() => [...threads.values()].filter((t) => isOpen(t) && inMargin(t)), [threads]);

  useLayoutTick(
    body,
    () => {
      const origin = layer.current?.getBoundingClientRect();
      const view = editor.prosemirrorView;
      const columnBox = frame?.closest('.page-column')?.getBoundingClientRect();
      const areaBox = frame?.closest('.page-scroll')?.getBoundingClientRect();
      if (!origin || !view || !columnBox || !areaBox) return;
      const left = Math.round(columnBox.right - origin.left + MARGIN_GAP);
      const width = Math.max(160, Math.min(MARGIN_WIDTH, Math.round(areaBox.right - 16 - (columnBox.right + MARGIN_GAP))));
      setColumn((c) => (c?.left === left && c.width === width ? c : { left, width }));
      const wanted: Item[] = [];
      for (const t of list) {
        const meta = t.metadata as Meta;
        let top: number | null = null;
        if (meta.anchor === 'block') {
          const content = meta.block ? blockContentOf(body, meta.block) : null;
          if (content) top = content.getBoundingClientRect().top - origin.top;
        } else {
          const at = positions.get(t.id);
          if (at) {
            try {
              top = view.coordsAtPos(Math.min(at.from + 1, view.state.doc.content.size)).top - origin.top;
            } catch {
              top = null;
            }
          }
        }
        if (top !== null) wanted.push({ id: t.id, top: Math.round(top) });
      }
      wanted.sort((a, b) => a.top - b.top);
      // Pushed down below the one above (its height as drawn; a new one counts as one line).
      let floor = -Infinity;
      const next = wanted.map((w) => {
        const top = Math.max(w.top, floor);
        floor = top + (shown.current.get(w.id)?.offsetHeight ?? 72) + STACK_GAP;
        return { id: w.id, top };
      });
      setItems((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    },
    [list, positions, heights, frame],
  );

  const byId = new Map(list.map((t) => [t.id, t]));
  return (
    <div ref={layer} className="ern-comment-overlay" data-testid="comment-margin">
      {column &&
        items.map((it) => {
          const t = byId.get(it.id);
          if (!t) return null;
          return (
            <div
              key={it.id}
              ref={(el) => {
                const was = shown.current.get(it.id);
                if (was && was !== el) sizes?.unobserve(was);
                if (el) {
                  shown.current.set(it.id, el);
                  sizes?.observe(el);
                } else shown.current.delete(it.id);
              }}
              className="ern-margin-thread"
              data-thread-id={it.id}
              data-selected={selected === it.id ? 'true' : 'false'}
              style={{ top: it.top, left: column.left, width: column.width }}
            >
              <CommentThread thread={t} selected={selected === it.id} {...focus(t)} />
            </div>
          );
        })}
    </div>
  );
}

function Bubbles({ editor, body }: { editor: AnyEditor; body: HTMLElement | null }) {
  const m = useT();
  const threads = useThreads();
  const ext = useExtension(CommentsExtension);
  const positions = useExtensionState(CommentsExtension, { selector: (s) => s.threadPositions }) as Map<string, { from: number; to: number }>;
  const layer = useRef<HTMLDivElement>(null);
  const [bubbles, setBubbles] = useState<Bubble[]>([]);

  useLayoutTick(
    body,
    () => {
      const origin = layer.current?.getBoundingClientRect();
      const view = editor.prosemirrorView;
      if (!origin || !view || !body) return;
      // The block (its id) of each open text thread, from where its mark starts; and the blocks with a badge.
      const byBlock = new Map<string, ThreadData[]>();
      const badged = new Set<string>();
      for (const t of threads.values()) {
        const meta = t.metadata as Meta;
        if (!isOpen(t)) continue;
        if (meta.anchor === 'block' && meta.block) badged.add(meta.block);
        if (meta.anchor !== 'text') continue;
        const at = positions.get(t.id);
        if (!at) continue;
        let blockId: string | null = null;
        try {
          const $pos = view.state.doc.resolve(Math.min(at.from + 1, view.state.doc.content.size));
          for (let d = $pos.depth; d >= 0 && !blockId; d--) {
            const node = $pos.node(d);
            if (node.type.name === 'blockContainer' && typeof node.attrs.id === 'string') blockId = node.attrs.id;
          }
        } catch {
          blockId = null;
        }
        if (blockId) byBlock.set(blockId, [...(byBlock.get(blockId) ?? []), t]);
      }
      const next: Bubble[] = [];
      for (const [blockId, list] of byBlock) {
        const content = blockContentOf(body, blockId);
        if (!content) continue;
        const box = content.getBoundingClientRect();
        list.sort((a, b) => (positions.get(a.id)?.from ?? 0) - (positions.get(b.id)?.from ?? 0));
        next.push({
          blockId,
          ids: list.map((t) => t.id),
          label: m.comments.countOn(list.length, blockLabel(m, content.getAttribute('data-content-type') ?? '')),
          top: Math.round(box.top - origin.top),
          left: Math.round(box.right - origin.left) + 8 + (badged.has(blockId) ? BADGE_ROOM : 0),
        });
      }
      setBubbles((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    },
    [threads, positions, m],
  );

  // One click opens the block's first thread, the next click its next one.
  const open = (b: Bubble) => {
    const now = ext.store.state.selectedThreadId;
    const at = now ? b.ids.indexOf(now) : -1;
    ext.selectThread(b.ids[(at + 1) % b.ids.length], false);
  };
  return (
    <div ref={layer} className="ern-comment-overlay" data-testid="comment-bubbles">
      {bubbles.map((b) => (
        <button
          key={b.blockId}
          type="button"
          className="ern-block-comment-badge ern-comment-bubble"
          data-testid="comment-bubble"
          data-block-id={b.blockId}
          aria-label={b.label}
          title={b.label}
          style={{ top: b.top, left: b.left }}
          onClick={() => open(b)}
        >
          <MessageSquare size={14} aria-hidden />
          <span>{b.ids.length}</span>
        </button>
      ))}
    </div>
  );
}
