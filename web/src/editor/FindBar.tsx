import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale, useT } from '../i18n';
import { FIND_CURRENT_HIGHLIGHT, FIND_HIGHLIGHT, findRanges } from './find';

// Find in page (Plan 3 Task 11): ⌘F on a page opens this bar at the top right of the page area
// (the shell's key, shell/shortcuts.ts), in place of the browser's own find. It searches the
// page's title and body (find.ts) and paints the matches with the CSS Custom Highlight API; the
// count follows the page while it changes (someone types): 150 ms after it settles, and at least
// once a second while it keeps changing. A query is searched 120 ms after typing stops (Enter
// searches at once). Enter and Shift+Enter step to the next and previous match, Esc closes (from
// any control of the bar). Without the Highlight API (older Safari) the matches are drawn as an
// overlay of boxes outside the page's DOM: nothing is selected, so the focus stays in the box and
// this person's cursor in the shared page does not move. This module loads with the shell
// (PageView): it imports nothing of the editor's.

/** The page whose find bar is open, and a counter that asks it to take focus again (⌘F once more). */
let state: { pageId: string | null; focus: number; returnTo: HTMLElement | null } = { pageId: null, focus: 0, returnTo: null };
const listeners = new Set<() => void>();
const set = (next: typeof state) => {
  state = next;
  for (const l of [...listeners]) l();
};

/** ⌘F: opens page `pageId`'s find bar, or puts the focus back in it with its query selected. */
export function openFind(pageId: string) {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const returnTo = state.pageId === pageId ? state.returnTo : active;
  set({ pageId, focus: state.focus + 1, returnTo });
}

export function closeFind() {
  if (state.pageId !== null) set({ pageId: null, focus: state.focus, returnTo: null });
}

/** The page whose find bar is open (null: none). */
export function useFindOpen(): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state.pageId,
    () => null,
  );
}

const highlights = () => (typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight === 'function' ? CSS.highlights : null);

/** The page's text the bar searches: its title and its body. */
function rootsOf(page: HTMLElement | null): HTMLElement[] {
  if (!page) return [];
  return [page.querySelector<HTMLElement>('[data-testid="page-title"]'), page.querySelector<HTMLElement>('[data-testid="editor-body"]')].filter(
    (el): el is HTMLElement => !!el,
  );
}

/** Scrolls `scroller` so `range` is in view (the middle of the page when it is outside). */
function reveal(range: Range, scroller: HTMLElement) {
  const rect = range.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  if (rect.top >= box.top + 8 && rect.bottom <= box.bottom - 8) return;
  scroller.scrollTop += rect.top - box.top - box.height / 2;
}

/** The quiet time before a search: after typing in the box, and after the page changes. */
const QUERY_MS = 120;
const RECOUNT_MS = 150;
/** The longest a recount waits while the page keeps changing. */
const RECOUNT_MAX_MS = 1000;
/** Matches the overlay (no Highlight API) draws at most. */
const OVERLAY_MAX = 500;

type Box = { key: string; left: number; top: number; width: number; height: number; current: boolean };

/** The overlay's boxes: each match's line boxes, inside the page's visible area. */
function boxesOf(ranges: Range[], current: Range | null, scroller: HTMLElement): Box[] {
  const view = scroller.getBoundingClientRect();
  const out: Box[] = [];
  ranges.slice(0, OVERLAY_MAX).forEach((range, i) => {
    let k = 0;
    for (const r of range.getClientRects()) {
      const top = Math.max(r.top, view.top);
      const bottom = Math.min(r.bottom, view.bottom);
      if (r.width <= 0 || bottom <= top) continue;
      out.push({ key: `${i}-${k++}`, left: r.left, top, width: r.width, height: bottom - top, current: range === current });
    }
  });
  return out;
}

export function FindBar({ page }: { page: HTMLElement | null }) {
  const m = useT();
  const locale = useLocale();
  const input = useRef<HTMLInputElement>(null);
  /** What is in the box, and what was searched (120 ms after typing stops). */
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [ranges, setRanges] = useState<Range[]>([]);
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [index, setIndex] = useState(0);
  /** Set when the current match should come into view (a new query, a step), not when others type. */
  const [scroll, setScroll] = useState(0);
  const focus = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state.focus,
    () => 0,
  );

  // ⌘F (again): the focus in the box, the query selected.
  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focus]);

  useEffect(() => {
    if (query === search) return;
    const timer = setTimeout(() => setSearch(query), QUERY_MS);
    return () => clearTimeout(timer);
  }, [query, search]);

  // The matches: for a new search, and again while the page changes (150 ms after it settles, at
  // most 1 s after the first change). The title and body are looked up again each time.
  useEffect(() => {
    const count = () => rootsOf(page).flatMap((root) => findRanges(root, search, locale));
    setRanges(count());
    setIndex(0);
    setScroll((n) => n + 1);
    if (!page || !search.trim()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = 0;
    const observer = new MutationObserver(() => {
      const now = Date.now();
      if (timer === undefined) first = now;
      else clearTimeout(timer);
      timer = setTimeout(
        () => {
          timer = undefined;
          const next = count();
          setRanges(next);
          setIndex((i) => Math.min(i, Math.max(0, next.length - 1)));
        },
        Math.max(0, Math.min(RECOUNT_MS, first + RECOUNT_MAX_MS - now)),
      );
    });
    observer.observe(page, { childList: true, subtree: true, characterData: true });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [page, search, locale]);

  // Paint the matches; the current one on top. Gone when the bar closes.
  const current = ranges[index] ?? null;
  useEffect(() => {
    const registry = highlights();
    if (!registry) return;
    registry.set(FIND_HIGHLIGHT, new Highlight(...ranges));
    registry.set(FIND_CURRENT_HIGHLIGHT, new Highlight(...(current ? [current] : [])));
  }, [ranges, current]);
  useEffect(
    () => () => {
      highlights()?.delete(FIND_HIGHLIGHT);
      highlights()?.delete(FIND_CURRENT_HIGHLIGHT);
    },
    [],
  );

  // The current match comes into view after a new query or a step.
  useEffect(() => {
    if (current && page) reveal(current, page);
    // `current` is read when a step or a new query asks for it, not when the page changes.
  }, [scroll]);

  // No Highlight API: the overlay's boxes, placed again when the page scrolls or resizes.
  useEffect(() => {
    if (highlights() || !page) return;
    let frame = 0;
    const place = () => {
      frame = 0;
      setBoxes(boxesOf(ranges, current, page));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    place();
    page.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      page.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [page, ranges, current]);

  const step = (by: number) => {
    if (query !== search) {
      // Enter before the search ran: search now, from the first match.
      setSearch(query);
      return;
    }
    if (ranges.length === 0) return;
    setIndex((i) => (i + by + ranges.length) % ranges.length);
    setScroll((n) => n + 1);
  };

  const close = () => {
    const back = state.returnTo;
    closeFind();
    if (back?.isConnected) back.focus({ preventScroll: true });
  };

  const counter = !search.trim() ? null : ranges.length === 0 ? m.find.none : m.find.count(index + 1, ranges.length);
  return (
    <div
      className="find-bar"
      data-testid="find-bar"
      role="search"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
    >
      <input
        ref={input}
        type="search"
        className="find-input"
        placeholder={m.find.placeholder}
        aria-label={m.find.placeholder}
        value={query}
        spellCheck={false}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }
        }}
      />
      <span className="find-count" data-testid="find-count" aria-live="polite">
        {counter}
      </span>
      <button type="button" className="icon-button" aria-label={m.find.previous} title={m.find.previous} disabled={ranges.length === 0} onClick={() => step(-1)}>
        <ChevronUp size={16} />
      </button>
      <button type="button" className="icon-button" aria-label={m.find.next} title={m.find.next} disabled={ranges.length === 0} onClick={() => step(1)}>
        <ChevronDown size={16} />
      </button>
      <button type="button" className="icon-button" aria-label={m.find.close} title={m.find.close} onClick={close}>
        <X size={16} />
      </button>
      {boxes.length > 0 && (
        <div className="find-overlay" aria-hidden>
          {boxes.map((b) => (
            <span key={b.key} className={`find-mark${b.current ? ' current' : ''}`} style={{ left: b.left, top: b.top, width: b.width, height: b.height }} />
          ))}
        </div>
      )}
    </div>
  );
}
