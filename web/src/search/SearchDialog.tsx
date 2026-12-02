import { MAX_SEARCH_CHARS, normalizeForSearch, parseSearchQuery, type SearchHit } from '@ernation/shared';
import { Database, FileText, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { api, type Tree, type TreePage } from '../api';
import { currentPlatform } from '../editor/shortcuts';
import { errorText, formatDate, useT, type Messages } from '../i18n';
import { PageIcon } from '../page/PageIcon';
import { openPage } from '../shell/actions';
import { RECENTS_SHOWN, useRecents, visibleRecents } from '../shell/recents-store';
import { openSettings } from '../settings/settings-ui';
import { ancestors, buildModel, rootOf, type Model } from '../shell/tree-model';
import { openTeamspaceView } from '../teamspaces/teamspace-ui';
import { Modal } from '../ui/Modal';
import { menuMove } from '../ui/menu-keys';
import { SearchFilters } from './SearchFilters';
import { createSearchStore } from './search-store';
import './search.css';

// Quick find (Plan 6 Task 2, parity 2.18): the search window of the sidebar's search row, of
// Cmd/Ctrl+P and Cmd/Ctrl+K anywhere, and of a new tab (the tab strip's "+" and, in the desktop
// app, Cmd+T; parity 2.21). With nothing typed it lists the recently opened pages the tree still
// holds and asks the server nothing; typing searches titles, bodies and row values through
// POST /api/search (search-store.ts), with the filters and sorts of SearchFilters.
// Up/Down move, Enter opens in the current tab, Cmd/Ctrl+Enter in a new tab, Escape closes.
// `new_tab`: Enter opens the pick in the new tab. Opened by Cmd+T, the empty tab is already
// there and Escape leaves it; opened by "+", the tab is made only by a pick and Escape opens nothing.
// It opens over any other layer (the center peek, Ayarlar, a teamspace window) and before the tree
// is read (no recent pages or paths then, but the server can search). A pick closes those windows.

export type SearchMode = 'open' | 'new_tab';
export type SearchRequest = { mode: SearchMode; tabOpened?: boolean };

let request: (SearchRequest & { n: number }) | null = null;
let opened = 0;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};

/** Opens the search window (a new request replaces the one on screen). */
export function openSearch(r: SearchRequest) {
  request = { ...r, n: ++opened };
  emit();
}
export function closeSearch() {
  if (!request) return;
  request = null;
  emit();
}
export const searchOpen = () => request !== null;
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useSearchRequest = () => useSyncExternalStore(subscribe, () => request, () => request);

const NO_TREE: Tree = { teamspaces: [], pages: [], favorites: [], shared: [], epoch: '', seq: 0 };
const EMPTY_MODEL = buildModel(NO_TREE);

/** The window, while one is asked for (Shell renders it; `model` is null until the tree is read). */
export function SearchWindow({ model, meId }: { model: Model | null; meId: string }) {
  const r = useSearchRequest();
  if (!r) return null;
  return <SearchDialog key={r.n} mode={r.mode} tabOpened={!!r.tabOpened} model={model ?? EMPTY_MODEL} treeRead={!!model} meId={meId} onClose={closeSearch} />;
}

type Item = { id: string; title: string; icon: string | null; kind: TreePage['kind']; path: string; hit?: SearchHit };

/** The words of `q` to mark in a title or snippet: its terms and the words of its phrases, folded. */
function markedWords(q: string): string[] {
  const parsed = parseSearchQuery(q);
  if (!parsed.ok) return [];
  return [...parsed.terms, ...parsed.phrases.flatMap((p) => p.split(' '))].filter((w) => w.length > 0);
}

const WORD = /[\p{L}\p{N}\p{M}]/u;

/**
 * `text` cut into plain and bold parts: bold where a word of the query starts a word of the text,
 * compared folded (Turkish letters and accents as the server folds them), as the search matches.
 */
export function highlight(text: string, words: string[]): { text: string; bold: boolean }[] {
  if (!words.length || !text) return [{ text, bold: false }];
  // The folded text, and for each of its characters the index of the original character it came from.
  const chars = Array.from(text);
  let folded = '';
  const from: number[] = [];
  chars.forEach((c, i) => {
    const f = normalizeForSearch(c);
    folded += f;
    for (let k = 0; k < f.length; k++) from.push(i);
  });
  const bold = new Array<boolean>(chars.length).fill(false);
  for (const w of words) {
    for (let at = folded.indexOf(w); at >= 0; at = folded.indexOf(w, at + 1)) {
      if (at > 0 && WORD.test(folded[at - 1]!)) continue;
      for (let k = at; k < at + w.length; k++) bold[from[k]!] = true;
    }
  }
  const parts: { text: string; bold: boolean }[] = [];
  chars.forEach((c, i) => {
    const last = parts.at(-1);
    if (last && last.bold === bold[i]) last.text += c;
    else parts.push({ text: c, bold: bold[i]! });
  });
  return parts;
}

function Marked({ text, words }: { text: string; words: string[] }) {
  return (
    <>
      {highlight(text, words).map((p, i) => (p.bold ? <strong key={i}>{p.text}</strong> : <span key={i}>{p.text}</span>))}
    </>
  );
}

const titleOf = (p: { title: string }, m: Messages) => p.title || m.untitled;

/** Where a page lives, as the tree knows it: its space, then its ancestors. */
function treePath(model: Model, id: string, m: Messages, through: TreePage[]): string {
  const root = rootOf(model, id);
  const space = root.kind === 'teamspace' ? model.teamspaces.find((t) => t.id === root.id)?.name : root.kind === 'private' ? m.sidebar.private : undefined;
  return [...(space ? [space] : []), ...through.map((p) => titleOf(p, m))].join(' › ');
}

/**
 * A result's path (F3): the tree's ancestors when the tree holds the page; a row (which the tree
 * never holds) or a page under a hidden-from-the-tree parent shows its parent through the tree when
 * the tree holds that parent (a row: "database › row"), else the parent's title; with no parent
 * (hidden from the reader) and nothing in the tree, no path.
 */
export function pathOf(model: Model, hit: Pick<SearchHit, 'id' | 'parent'>, m: Messages): string {
  if (model.byId.has(hit.id)) return treePath(model, hit.id, m, ancestors(model, hit.id));
  if (!hit.parent) return '';
  const parent = model.byId.get(hit.parent.id);
  if (parent) return treePath(model, parent.id, m, [...ancestors(model, parent.id), parent]);
  return titleOf(hit.parent, m);
}

export function SearchDialog(props: { mode: SearchMode; tabOpened?: boolean; model: Model; treeRead?: boolean; meId: string; onClose: () => void }) {
  const m = useT();
  const { mode, tabOpened, model, treeRead = true, meId, onClose } = props;
  const store = useMemo(() => createSearchStore({ search: api.search, now: () => Date.now() }), []);
  useEffect(() => () => store.dispose(), [store]);
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const recents = useRecents(meId);
  const recentIds = useMemo(() => visibleRecents(recents, (id) => model.byId.has(id)), [recents, model]);
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const platform = currentPlatform();
  const typed = state.q.trim().length > 0;
  const words = useMemo(() => markedWords(state.q), [state.q]);

  // Nothing typed: the recent pages (else, for someone who opened none yet, the first pages of the tree).
  const items = useMemo<Item[]>(() => {
    if (typed) return state.results.map((h) => ({ id: h.id, title: h.title, icon: h.icon, kind: h.kind, path: pathOf(model, h, m), hit: h }));
    const pages = recentIds.length
      ? recentIds.map((id) => model.byId.get(id)!)
      : [...model.byId.values()].filter((p) => p.kind !== 'row').slice(0, RECENTS_SHOWN);
    return pages.map((p) => ({ id: p.id, title: p.title, icon: p.icon, kind: p.kind, path: pathOf(model, { id: p.id, parent: null }, m) }));
  }, [typed, state.results, recentIds, model, m]);
  const heading = !typed && recentIds.length ? m.search.recent : null;

  // A new query, filter or sort starts at the first result; "Daha fazla" keeps the place.
  useEffect(() => setActive(0), [state.q, state.filters, state.sort]);
  const current = Math.min(active, Math.max(0, items.length - 1));
  useEffect(() => {
    list.current?.querySelector(`#search-item-${current}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [current]);

  const message =
    state.error === 'search_too_short'
      ? m.search.tooShort
      : state.error
        ? errorText({ code: state.error }, m)
        : items.length === 0 && (typed ? !state.loading : treeRead)
          ? m.search.none
          : null;

  const open = (item: Item | undefined, inNewTab: boolean) => {
    if (!item) return;
    onClose();
    // A window the search was opened over would hide the page.
    openSettings(null);
    openTeamspaceView(null);
    const info = { title: item.title, icon: item.icon };
    if (mode === 'new_tab') openPage(item.id, { ...info, newTab: !tabOpened });
    else openPage(item.id, { ...info, newTab: inNewTab });
  };

  // Enter while the typed query's answer is still coming (the quiet time, the request) waits for it:
  // the rows on screen belong to the query before, and opening one would open what was not asked for.
  const waiting = useRef<{ inNewTab: boolean } | null>(null);
  useEffect(() => {
    if (!waiting.current) return;
    // The box was cleared before the answer: that Enter was for a query no longer asked (N3).
    if (!typed) return void (waiting.current = null);
    if (state.loading) return;
    const { inNewTab } = waiting.current;
    waiting.current = null;
    if (!state.error) open(items[current], inNewTab);
  });

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const to = e.key === 'ArrowDown' || e.key === 'ArrowUp' ? menuMove(e.key, current, items.length) : null;
    if (to !== null) {
      e.preventDefault();
      setActive(to);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const inNewTab = platform === 'mac' ? e.metaKey : e.ctrlKey;
      if (typed && state.loading) waiting.current = { inNewTab };
      else open(items[current], inNewTab);
    }
  };

  const label = mode === 'new_tab' ? m.tabs.pick : m.search.title;
  return (
    <Modal label={label} onClose={onClose} bare className="search-dialog" searchOver>
      <div className="search-head">
        <Search size={18} className="search-head-icon" aria-hidden />
        <input
          className="search-input"
          aria-label={label}
          placeholder={m.search.placeholder}
          value={state.q}
          role="combobox"
          aria-expanded={items.length > 0}
          aria-controls="search-list"
          aria-activedescendant={items[current] ? `search-item-${current}` : undefined}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_SEARCH_CHARS}
          onChange={(e) => store.setQuery(e.target.value)}
          onKeyDown={onKey}
        />
      </div>
      <SearchFilters model={model} filters={state.filters} sort={state.sort} onFilters={store.setFilters} onSort={store.setSort} />
      <div className="search-body" ref={list}>
        {heading && <div className="menu-heading">{heading}</div>}
        {/* Mounted from the start so screen readers announce a change; outside the listbox, which holds only options. */}
        <div role="status" className={message ? 'menu-empty' : undefined}>
          {message}
        </div>
        <div className="search-list" id="search-list" role="listbox" aria-label={heading ?? m.search.results} hidden={items.length === 0}>
          {items.map((it, i) => (
            <ResultRow key={it.id} item={it} index={i} active={i === current} words={words} onHover={() => setActive(i)} onOpen={(e) => open(it, platform === 'mac' ? e.metaKey : e.ctrlKey)} />
          ))}
        </div>
        {typed && state.next && (
          <button type="button" className="search-more" disabled={state.loading} onClick={() => store.loadMore()}>
            {m.search.more}
          </button>
        )}
        {/* Its own live region, mounted from the start: a cut answer is announced too. */}
        <div className="search-truncated" role="status" aria-live="polite">
          {typed && state.truncated ? m.search.truncated : null}
        </div>
      </div>
      <div className="search-foot">{m.search.openHint(platform === 'mac' ? '⌘' : 'Ctrl+')}</div>
    </Modal>
  );
}

function ResultRow(props: { item: Item; index: number; active: boolean; words: string[]; onHover: () => void; onOpen: (e: { metaKey: boolean; ctrlKey: boolean }) => void }) {
  const m = useT();
  const { item, index, active, words, onHover, onOpen } = props;
  const hit = item.hit;
  const fallback: ReactNode = item.kind === 'database' ? <Database size={18} /> : <FileText size={18} />;
  const title = titleOf(item, m);
  return (
    <div
      id={`search-item-${index}`}
      role="option"
      aria-selected={active}
      className={`search-item${active ? ' active' : ''}`}
      onMouseMove={active ? undefined : onHover}
      // The input keeps the focus (the list is read through aria-activedescendant).
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => onOpen(e)}
      // A middle click opens the result in a new tab, as a link would.
      onAuxClick={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        onOpen({ metaKey: true, ctrlKey: true });
      }}
    >
      <span className="search-item-icon">
        <PageIcon icon={item.icon} size={18} fallback={fallback} />
      </span>
      <span className="search-item-main">
        <span className="search-item-line">
          <span className="search-item-title" title={title}>
            <Marked text={title} words={words} />
          </span>
          {item.path && (
            <span className="search-item-path" title={item.path}>
              {item.path}
            </span>
          )}
        </span>
        {hit?.snippet && (
          <span className="search-item-snippet">
            <Marked text={hit.snippet} words={words} />
          </span>
        )}
      </span>
      {hit?.hit === 'props' && <span className="search-item-tag">{m.search.propsHit}</span>}
      {hit && <span className="search-item-date">{editedLabel(hit.edited_at)}</span>}
    </div>
  );
}

/** The edit date: day and month, with the year when it is not this year's. */
function editedLabel(ms: number): string {
  const sameYear = new Date(ms).getFullYear() === new Date().getFullYear();
  return formatDate(ms, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}
