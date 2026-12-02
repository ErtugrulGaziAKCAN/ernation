import { CommentsExtension, type ThreadData } from '@blocknote/core/comments';
import { useExtension, useExtensionState, useThreads } from '@blocknote/react';
import { MessageSquare } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, type FocusEvent } from 'react';
import type { AnyEditor } from '../editor/actions';
import { useT } from '../i18n';
import { blockContentOf, blockLabel, useLayoutTick } from './BlockComments';
import { setMarginShown } from './comment-state';
import { CommentThread } from './CommentThread';
import { useThreadFocus } from './NewThread';
import { useSizeWatch } from './size-watch';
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
/** A block's badge (its block threads) sits where a bubble would: the bubble goes past it (before the badge is drawn: its usual width). */
const BADGE_ROOM = 56;
/** A bubble's box, for keeping it off the badges and chips beside it. */
const BUBBLE_HEIGHT = 26;
const BUBBLE_WIDTH = 48;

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
  const [items, setItems] = useState<Item[]>([]);
  const [column, setColumn] = useState<{ left: number; width: number } | null>(null);
  // A thread growing (its reply box opening, a reply arriving) moves the ones below it: its real
  // height change asks for one more placing; idle frames ask for nothing (review round 1, finding 1).
  const again = useRef<() => void>(() => undefined);
  const watch = useSizeWatch(() => again.current());

  const list = useMemo(() => [...threads.values()].filter((t) => isOpen(t) && inMargin(t)), [threads]);

  again.current = useLayoutTick(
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
      const drawn = (id: string) => layer.current?.querySelector<HTMLElement>(`.ern-margin-thread[data-thread-id="${CSS.escape(id)}"]`)?.offsetHeight;
      let floor = -Infinity;
      const next = wanted.map((w) => {
        const top = Math.max(w.top, floor);
        floor = top + (drawn(w.id) ?? 72) + STACK_GAP;
        return { id: w.id, top };
      });
      setItems((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    },
    [list, positions, frame],
  );

  const byId = new Map(list.map((t) => [t.id, t]));
  return (
    <div ref={layer} className="ern-comment-overlay" data-testid="comment-margin">
      {column &&
        items.map((it) => {
          const t = byId.get(it.id);
          if (!t) return null;
          const handlers = focus(t);
          return (
            <MarginThread
              key={it.id}
              thread={t}
              selected={selected === it.id}
              top={it.top}
              left={column.left}
              width={column.width}
              watch={watch(it.id)}
              onFocus={handlers.onFocus}
              onBlur={handlers.onBlur}
            />
          );
        })}
    </div>
  );
}

/** One thread beside the text; drawn again only when its thread, selection or place changes. */
const MarginThread = memo(function MarginThread(props: {
  thread: ThreadData;
  selected: boolean;
  top: number;
  left: number;
  width: number;
  watch: (el: HTMLElement | null) => void;
  onFocus: (e: FocusEvent) => void;
  onBlur: (e: FocusEvent) => void;
}) {
  const { thread, selected } = props;
  return (
    <div ref={props.watch} className="ern-margin-thread" data-thread-id={thread.id} data-selected={selected ? 'true' : 'false'} style={{ top: props.top, left: props.left, width: props.width }}>
      <CommentThread thread={thread} selected={selected} tabIndex={0} onFocus={props.onFocus} onBlur={props.onBlur} />
    </div>
  );
});

function Bubbles({ editor, body }: { editor: AnyEditor; body: HTMLElement | null }) {
  const m = useT();
  const threads = useThreads();
  const ext = useExtension(CommentsExtension);
  const positions = useExtensionState(CommentsExtension, { selector: (s) => s.threadPositions }) as Map<string, { from: number; to: number }>;
  const layer = useRef<HTMLDivElement>(null);
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  // The block badges and reaction chips sit at the same right edge (BlockComments, ReactionChips):
  // a bubble goes past them, so it is placed again whenever they move.
  const [others, setOthers] = useState(0);
  useEffect(() => {
    const root = body?.closest('.bn-container');
    if (!root || typeof MutationObserver === 'undefined') return;
    const watch = new MutationObserver((records) => {
      if (records.some((r) => !layer.current?.contains(r.target))) setOthers((n) => n + 1);
    });
    for (const el of root.querySelectorAll('.ern-comment-overlay')) if (el !== layer.current) watch.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
    return () => watch.disconnect();
  }, [body]);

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
      // What else sits beside the blocks: the badges' rows and the reaction chips' lines.
      const taken = [...(body.closest('.bn-container')?.querySelectorAll('.ern-comment-overlay > *') ?? [])]
        .filter((el) => !layer.current?.contains(el))
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
        .map((r) => ({ top: r.top - origin.top, bottom: r.bottom - origin.top, left: r.left - origin.left, right: r.right - origin.left }));
      const next: Bubble[] = [];
      for (const [blockId, list] of byBlock) {
        const content = blockContentOf(body, blockId);
        if (!content) continue;
        const box = content.getBoundingClientRect();
        list.sort((a, b) => (positions.get(a.id)?.from ?? 0) - (positions.get(b.id)?.from ?? 0));
        const top = Math.round(box.top - origin.top);
        let left = Math.round(box.right - origin.left) + 8 + (badged.has(blockId) && taken.length === 0 ? BADGE_ROOM : 0);
        // Past anything already on this line (a badge row, a chip line), however many there are.
        for (let moved = true; moved; ) {
          moved = false;
          for (const r of taken) {
            if (r.bottom > top + 2 && r.top < top + BUBBLE_HEIGHT && r.right > left && r.left < left + BUBBLE_WIDTH) {
              left = Math.round(r.right) + 4;
              moved = true;
            }
          }
        }
        next.push({ blockId, ids: list.map((t) => t.id), label: m.comments.countOn(list.length, blockLabel(m, content.getAttribute('data-content-type') ?? '')), top, left });
      }
      setBubbles((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    },
    [threads, positions, m, others],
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
