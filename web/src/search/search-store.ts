import { ERRORS, parseSearchQuery, type ErrorCode, type SearchHit, type SearchInput, type SearchResult, type SearchSort } from '@ernation/shared';

// The quick find's state (Plan 6 Task 2): the query, the filters and the sort the window shows,
// and the answers of POST /api/search for them. Typing sends one request 150 ms after the last
// keystroke, and nothing while the query is too short for the server's rule (parseSearchQuery);
// a change the server would read the same way (spaces, case, accents) sends nothing again; a
// filter or sort change sends at once. Every request carries a sequence number, so an answer
// that arrives after a newer request was sent is dropped (a slow answer never replaces a newer
// one), and the superseded request is aborted.

export type SearchFilters = Omit<SearchInput, 'q' | 'sort' | 'cursor' | 'limit'>;

export type SearchState = {
  q: string;
  filters: SearchFilters;
  sort: SearchSort;
  results: SearchHit[];
  /** A request is waiting to be sent or for its answer. */
  loading: boolean;
  error: ErrorCode | null;
  /** The cursor of the next page, when there is one. */
  next: string | null;
  /** The server stopped reading before the end (spec section 12): narrower filters would find more. */
  truncated: boolean;
};

export type SearchStore = {
  getState(): SearchState;
  subscribe(listener: () => void): () => void;
  setQuery(q: string): void;
  setFilters(filters: SearchFilters): void;
  setSort(sort: SearchSort): void;
  loadMore(): void;
  /** Stops a pending request (the window closed). */
  dispose(): void;
};

/** The quiet time after the last keystroke before a query is sent. */
export const SEARCH_DEBOUNCE_MS = 150;
/** Results per page. */
export const SEARCH_PAGE = 20;

const EMPTY = { results: [] as SearchHit[], next: null, truncated: false };

/** The filters as the request sends them: empty lists and an off switch are left out. */
function requestFilters(f: SearchFilters): SearchFilters {
  const out: SearchFilters = {};
  if (f.title_only) out.title_only = true;
  if (f.created_by?.length) out.created_by = f.created_by;
  if (f.teamspaces?.length) out.teamspaces = f.teamspaces;
  if (f.in?.length) out.in = f.in;
  if (f.date && (f.date.from !== undefined || f.date.to !== undefined)) out.date = f.date;
  return out;
}

const codeOf = (e: unknown): ErrorCode => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && Object.hasOwn(ERRORS, code) ? (code as ErrorCode) : 'unexpected';
};

/** The query as the server reads it (folded terms and phrases), or null when it is not one. */
function queryKey(q: string): string | null {
  const parsed = parseSearchQuery(q);
  return parsed.ok ? JSON.stringify([parsed.terms, parsed.phrases]) : null;
}

export function createSearchStore(deps: { search(input: SearchInput, signal?: AbortSignal): Promise<SearchResult>; now(): number }): SearchStore {
  let state: SearchState = { q: '', filters: {}, sort: 'best', ...EMPTY, loading: false, error: null };
  const listeners = new Set<() => void>();
  let sent = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the pending query is due (the last keystroke plus the quiet time). */
  let due = 0;
  /** The request on its way, to abort when a newer one replaces it. */
  let inFlight: AbortController | null = null;
  /** The query (queryKey) last sent or waiting to be sent: retyping it the same way sends nothing. */
  let lastKey: string | null = null;

  const set = (patch: Partial<SearchState>) => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  const cancelTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  /** Drops every request sent or waiting: its answer will be ignored, and the one on its way is aborted. */
  const dropAll = () => {
    cancelTimer();
    sent++;
    inFlight?.abort();
    inFlight = null;
  };

  const send = (cursor: string | null) => {
    dropAll();
    const seq = sent;
    const controller = new AbortController();
    inFlight = controller;
    lastKey = queryKey(state.q);
    const input: SearchInput = { q: state.q, ...requestFilters(state.filters), sort: state.sort, limit: SEARCH_PAGE };
    if (cursor) input.cursor = cursor;
    set({ loading: true, error: null });
    deps.search(input, controller.signal).then(
      (r) => {
        if (seq !== sent) return;
        inFlight = null;
        set({ results: cursor ? [...state.results, ...r.results] : r.results, next: r.next_cursor, truncated: r.truncated, loading: false, error: null });
      },
      (e: unknown) => {
        if (seq !== sent) return;
        inFlight = null;
        // Typing the same query again retries it (N4).
        lastKey = null;
        set({ loading: false, error: codeOf(e) });
      },
    );
  };

  /** Whether the query can be sent; otherwise the state says why (or is empty) and in-flight answers are dropped. */
  const ready = (): boolean => {
    if (!state.q.trim()) {
      dropAll();
      lastKey = null;
      set({ ...EMPTY, loading: false, error: null });
      return false;
    }
    if (!parseSearchQuery(state.q).ok) {
      dropAll();
      lastKey = null;
      set({ ...EMPTY, loading: false, error: 'search_too_short' });
      return false;
    }
    return true;
  };

  const fire = () => {
    timer = undefined;
    const wait = due - deps.now();
    if (wait > 0) timer = setTimeout(fire, wait);
    else send(null);
  };

  return {
    getState: () => state,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    setQuery(q) {
      if (q === state.q) return;
      set({ q });
      if (!ready()) return;
      // The same query as the one sent or waiting (another space, another case): nothing to send.
      const key = queryKey(q);
      if (key === lastKey) return;
      lastKey = key;
      due = deps.now() + SEARCH_DEBOUNCE_MS;
      // An answer still on its way is for an older query: it is aborted and dropped, so `loading`
      // holds until this query's answer. The last answer stays on screen until then.
      sent++;
      inFlight?.abort();
      inFlight = null;
      set({ loading: true, error: null });
      if (timer === undefined) timer = setTimeout(fire, SEARCH_DEBOUNCE_MS);
    },
    setFilters(filters) {
      set({ filters });
      if (ready()) send(null);
    },
    setSort(sort) {
      set({ sort });
      if (ready()) send(null);
    },
    loadMore() {
      if (!state.next || state.loading) return;
      send(state.next);
    },
    dispose() {
      dropAll();
    },
  };
}
