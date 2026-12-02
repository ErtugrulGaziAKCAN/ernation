import type { SearchHit, SearchInput, SearchResult } from '@ernation/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSearchStore, SEARCH_DEBOUNCE_MS } from '../src/search/search-store';

// The quick find's store (Plan 6 Task 2): one request 150 ms after the last keystroke, nothing for
// a query the server would refuse as too short, filters and sorts at once, older answers dropped,
// "Daha fazla" sends the cursor and appends.

const hit = (id: string): SearchHit => ({
  id, title: id, icon: null, kind: 'page', parent: null, space_kind: 'teamspace', space_id: null, hit: 'title', snippet: null, created_at: 1, created_by: 'u', edited_at: 2,
});

/** A search whose answers the test releases one by one. */
function fakeSearch() {
  const calls: { input: SearchInput; signal?: AbortSignal; resolve: (r: SearchResult) => void; reject: (e: unknown) => void }[] = [];
  const search = vi.fn(
    (input: SearchInput, signal?: AbortSignal) =>
      new Promise<SearchResult>((resolve, reject) => {
        calls.push({ input, signal, resolve, reject });
      }),
  );
  return { search, calls };
}

const answer = (ids: string[], next: string | null = null, truncated = false): SearchResult => ({ results: ids.map(hit), next_cursor: next, truncated });
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('search store', () => {
  it('typing waits 150 ms and sends one request', async () => {
    const { search, calls } = fakeSearch();
    const store = createSearchStore({ search, now: () => Date.now() });
    for (const q of ['büt', 'bütç', 'bütçe', 'bütçe ka']) {
      store.setQuery(q);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(search).not.toHaveBeenCalled();
    expect(store.getState().loading).toBe(true);
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS - 101);
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(calls[0]!.input).toEqual({ q: 'bütçe ka', sort: 'best', limit: 20 });
    calls[0]!.resolve(answer(['a', 'b'], null, true));
    await settle();
    expect(store.getState()).toMatchObject({ loading: false, error: null, next: null, truncated: true });
    expect(store.getState().results.map((r) => r.id)).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(1000);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('an older answer arriving after a newer one is dropped', async () => {
    const { search, calls } = fakeSearch();
    const store = createSearchStore({ search, now: () => Date.now() });
    store.setQuery('bütçe');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    store.setQuery('karar');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(calls.map((c) => c.input.q)).toEqual(['bütçe', 'karar']);
    calls[1]!.resolve(answer(['new']));
    await settle();
    calls[0]!.resolve(answer(['old']));
    await settle();
    expect(store.getState().results.map((r) => r.id)).toEqual(['new']);
    // An older failure is dropped too.
    store.setSort('edited_desc');
    store.setSort('created_asc');
    calls[3]!.resolve(answer(['newest']));
    calls[2]!.reject(Object.assign(new Error('x'), { code: 'invalid_cursor' }));
    await settle();
    expect(store.getState()).toMatchObject({ error: null, loading: false });
    expect(store.getState().results.map((r) => r.id)).toEqual(['newest']);
  });

  it('a 2-letter query sends nothing and sets search_too_short', async () => {
    const { search, calls } = fakeSearch();
    const store = createSearchStore({ search, now: () => Date.now() });
    store.setQuery('bütçe');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    store.setQuery('bü');
    // The answer to the longer query, still on its way, does not come back over the message.
    calls[0]!.resolve(answer(['late']));
    await vi.advanceTimersByTimeAsync(1000);
    expect(search).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ q: 'bü', error: 'search_too_short', loading: false, results: [] });
    // Nor does a filter change send it.
    store.setFilters({ title_only: true });
    expect(search).toHaveBeenCalledTimes(1);
    // A 2-character CJK word is a query (P6-R5); an empty one shows the recent pages, with no message.
    store.setQuery('東京');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledTimes(2);
    store.setQuery('');
    await vi.advanceTimersByTimeAsync(1000);
    expect(search).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ error: null, loading: false, results: [] });
  });

  it('a filter change re-runs at once with the same query', async () => {
    const { search, calls } = fakeSearch();
    const store = createSearchStore({ search, now: () => Date.now() });
    store.setQuery('bütçe');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    calls[0]!.resolve(answer(['a']));
    await settle();
    store.setFilters({ title_only: true, created_by: [], teamspaces: ['ts'], in: [], date: { field: 'edited', from: 5 } });
    expect(search).toHaveBeenCalledTimes(2);
    // Empty lists are left out of the request.
    expect(calls[1]!.input).toEqual({ q: 'bütçe', title_only: true, teamspaces: ['ts'], date: { field: 'edited', from: 5 }, sort: 'best', limit: 20 });
    store.setSort('created_asc');
    expect(search).toHaveBeenCalledTimes(3);
    expect(calls[2]!.input).toMatchObject({ q: 'bütçe', title_only: true, sort: 'created_asc' });
    // A failure says its code.
    calls[2]!.reject(Object.assign(new Error('x'), { code: 'invalid_request' }));
    await settle();
    expect(store.getState()).toMatchObject({ error: 'invalid_request', loading: false });
  });

  it('loadMore sends the cursor and appends', async () => {
    const { search, calls } = fakeSearch();
    const store = createSearchStore({ search, now: () => Date.now() });
    store.loadMore();
    expect(search).not.toHaveBeenCalled();
    store.setQuery('bütçe');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    calls[0]!.resolve(answer(['a', 'b'], 'c1'));
    await settle();
    expect(store.getState().next).toBe('c1');
    store.loadMore();
    store.loadMore(); // a second press while the first is on its way sends nothing
    expect(search).toHaveBeenCalledTimes(2);
    expect(calls[1]!.input).toEqual({ q: 'bütçe', sort: 'best', limit: 20, cursor: 'c1' });
    calls[1]!.resolve(answer(['c'], null));
    await settle();
    expect(store.getState().results.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(store.getState().next).toBeNull();
  });

  it('a superseded request is aborted, and a query the server reads the same way is not sent again (fix round 1, m3)', async () => {
    const { search, calls } = fakeSearch();
    const store = createSearchStore({ search, now: () => Date.now() });
    store.setQuery('bütçe');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(calls[0]!.signal?.aborted).toBe(false);
    // Spaces, case and accents change nothing the server reads: no new request, the first one stays.
    for (const q of ['bütçe ', '  bütçe', 'BÜTÇE', 'butce']) {
      store.setQuery(q);
      await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    }
    expect(search).toHaveBeenCalledTimes(1);
    expect(calls[0]!.signal?.aborted).toBe(false);
    // A new word: the request on its way is aborted at the keystroke, and its answer is dropped.
    store.setQuery('bütçe karar');
    expect(calls[0]!.signal?.aborted).toBe(true);
    calls[0]!.resolve(answer(['old']));
    await settle();
    expect(store.getState()).toMatchObject({ loading: true, results: [] });
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledTimes(2);
    // A filter change aborts it too; so does closing the window.
    store.setFilters({ title_only: true });
    expect(calls[1]!.signal?.aborted).toBe(true);
    store.dispose();
    expect(calls[2]!.signal?.aborted).toBe(true);
  });

  it('after a failed request, typing the same query again retries it (fix round 2, N4)', async () => {
    const { search, calls } = fakeSearch();
    const store = createSearchStore({ search, now: () => Date.now() });
    store.setQuery('bütçe');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    calls[0]!.reject(Object.assign(new Error('x'), { code: 'unexpected' }));
    await settle();
    expect(store.getState().error).toBe('unexpected');
    store.setQuery('bütçe ');
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledTimes(2);
    calls[1]!.resolve(answer(['a']));
    await settle();
    expect(store.getState()).toMatchObject({ error: null, loading: false });
  });
});
