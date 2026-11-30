import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale, useT } from '../i18n';
import { FIND_CURRENT_HIGHLIGHT, FIND_HIGHLIGHT, findRanges } from './find';

// Find in page (Plan 3 Task 11): ⌘F on a page opens this bar at the top right of the page area
// (the shell's key, shell/shortcuts.ts), in place of the browser's own find. It searches the
// page's title and body (find.ts) and paints the matches with the CSS Custom Highlight API; the
// count follows the page while it changes (someone types). Enter and Shift+Enter step to the next
// and previous match, Esc closes. Without the Highlight API (older Safari) the current match is
// selected instead, which changes no DOM either. This module loads with the shell (PageView): it
// imports nothing of the editor's.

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

/** Scrolls the page so `range` is in view (the middle of the page when it is outside). */
function reveal(range: Range) {
  const rect = range.getBoundingClientRect();
  const scroller = (range.startContainer.parentElement ?? null)?.closest<HTMLElement>('.page-scroll');
  if (!scroller) return;
  const box = scroller.getBoundingClientRect();
  if (rect.top >= box.top + 8 && rect.bottom <= box.bottom - 8) return;
  scroller.scrollTop += rect.top - box.top - box.height / 2;
}

const RECOUNT_MS = 150;

export function FindBar({ page }: { page: HTMLElement | null }) {
  const m = useT();
  const locale = useLocale();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [ranges, setRanges] = useState<Range[]>([]);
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

  // The matches: at once for a new query, and again (debounced) while the page changes.
  useEffect(() => {
    const roots = rootsOf(page);
    const count = () => roots.flatMap((root) => findRanges(root, query, locale));
    setRanges(count());
    setIndex(0);
    setScroll((n) => n + 1);
    if (!page || !query.trim()) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const next = count();
        setRanges(next);
        setIndex((i) => Math.min(i, Math.max(0, next.length - 1)));
      }, RECOUNT_MS);
    });
    for (const root of roots) observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [page, query, locale]);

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
    if (!current) return;
    reveal(current);
    if (!highlights()) {
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(current.cloneRange());
    }
    // `current` is read when a step or a new query asks for it, not when the page changes.
  }, [scroll]);

  const step = (by: number) => {
    if (ranges.length === 0) return;
    setIndex((i) => (i + by + ranges.length) % ranges.length);
    setScroll((n) => n + 1);
  };

  const close = () => {
    const back = state.returnTo;
    closeFind();
    if (back?.isConnected) back.focus({ preventScroll: true });
  };

  const counter = !query.trim() ? null : ranges.length === 0 ? m.find.none : m.find.count(index + 1, ranges.length);
  return (
    <div className="find-bar" data-testid="find-bar" role="search">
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
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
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
    </div>
  );
}
