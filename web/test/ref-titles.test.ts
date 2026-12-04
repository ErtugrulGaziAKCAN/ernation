import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageRef } from '../src/editor/blocks/logic';
import { askablePagesOnly, createRefTitles, REF_BATCH, REF_DELAY_MS, type RefPage } from '../src/editor/blocks/ref-titles';

// The titles of pages the sidebar tree lacks (database rows, pages under rows; P5b-R46): asked in
// batches from POST /api/pages/titles, kept for the page view, asked again when the change poll
// sees a change. An id the route omitted is "not available"; one not answered yet is loading.

const page = (id: string, title = `Başlık ${id}`): RefPage => ({ id, title, icon: null });
const flush = async () => {
  await vi.advanceTimersByTimeAsync(REF_DELAY_MS + 1);
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function make(answer: (ids: string[]) => RefPage[] | Promise<RefPage[]> = (ids) => ids.map((i) => page(i))) {
  const fetchTitles = vi.fn(async (ids: string[]) => answer(ids));
  return { r: createRefTitles({ fetchTitles }), fetchTitles };
}

describe('createRefTitles', () => {
  it('asks the ids wanted in one tick as one batch, once each, and answers found and omitted ids', async () => {
    const { r, fetchTitles } = make((ids) => ids.filter((i) => i !== 'hidden').map((i) => page(i)));
    r.want('a');
    r.want('b');
    r.want('a');
    r.want('hidden');
    expect(fetchTitles).not.toHaveBeenCalled();
    expect(r.snapshot().size).toBe(0);
    await flush();
    expect(fetchTitles).toHaveBeenCalledTimes(1);
    expect(fetchTitles).toHaveBeenCalledWith(['a', 'b', 'hidden']);
    expect(r.snapshot().get('a')).toEqual(page('a'));
    expect(r.snapshot().get('hidden')).toBeNull();
    // Known ids are never asked again by want.
    r.want('a');
    r.want('hidden');
    await flush();
    expect(fetchTitles).toHaveBeenCalledTimes(1);
  });

  it('splits more than the route takes into batches of REF_BATCH', async () => {
    const { r, fetchTitles } = make();
    const ids = Array.from({ length: REF_BATCH + 5 }, (_, i) => `p${i}`);
    for (const id of ids) r.want(id);
    await flush();
    expect(fetchTitles.mock.calls.map((c) => c[0].length)).toEqual([REF_BATCH, 5]);
    expect(r.snapshot().size).toBe(ids.length);
  });

  it('tells subscribers when answers arrive, with a new snapshot object', async () => {
    const { r } = make();
    const seen: unknown[] = [];
    const off = r.subscribe(() => seen.push(r.snapshot()));
    r.want('a');
    await flush();
    expect(seen).toHaveLength(1);
    off();
    r.want('b');
    await flush();
    expect(seen).toHaveLength(1);
  });

  it('refresh asks every known id again, keeps the old answer until the new one arrives, and picks up renames and new access', async () => {
    let title = 'Eski';
    let visible = false;
    const { r, fetchTitles } = make((ids) => ids.flatMap((i) => (i === 'row' ? [page(i, title)] : i === 'later' && visible ? [page(i)] : [])));
    r.want('row');
    r.want('later');
    await flush();
    expect(r.snapshot().get('row')?.title).toBe('Eski');
    expect(r.snapshot().get('later')).toBeNull();
    title = 'Yeni';
    visible = true;
    const before = r.snapshot();
    const done = r.refresh();
    expect(r.snapshot()).toBe(before);
    await done;
    expect(fetchTitles).toHaveBeenLastCalledWith(['row', 'later']);
    expect(r.snapshot().get('row')?.title).toBe('Yeni');
    expect(r.snapshot().get('later')?.title).toBe('Başlık later');
  });

  it('refresh with nothing known asks nothing; a failed answer leaves the old ones and never throws', async () => {
    const { r, fetchTitles } = make();
    await r.refresh();
    expect(fetchTitles).not.toHaveBeenCalled();
    r.want('a');
    await flush();
    fetchTitles.mockRejectedValueOnce(new Error('ağ'));
    await r.refresh();
    expect(r.snapshot().get('a')).toEqual(page('a'));
  });

  it('a first failed ask leaves the ids unanswered (still loading), and refresh asks them again', async () => {
    const { r, fetchTitles } = make();
    fetchTitles.mockRejectedValueOnce(new Error('ağ'));
    r.want('a');
    await flush();
    expect(r.snapshot().has('a')).toBe(false);
    await r.refresh();
    expect(r.snapshot().get('a')).toEqual(page('a'));
  });

  it('reset forgets everything, and an answer that arrives after it is dropped', async () => {
    let release: (v: RefPage[]) => void = () => {};
    const { r } = make(() => new Promise<RefPage[]>((res) => (release = res)));
    r.want('a');
    await flush();
    r.reset();
    release([page('a')]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.snapshot().size).toBe(0);
  });
});

describe('pageRef with resolved titles', () => {
  const tree = new Map([['t1', page('t1', 'Ağaçta')]]);
  const resolved = new Map<string, RefPage | null>([['row', page('row', 'Satır')], ['hidden', null]]);

  it('the tree first, then the route; "…" until answered; "not available" only for an omitted id', () => {
    expect(pageRef(tree, 't1', '', resolved)).toEqual({ kind: 'page', page: page('t1', 'Ağaçta') });
    expect(pageRef(tree, 'row', '', resolved)).toEqual({ kind: 'page', page: page('row', 'Satır') });
    expect(pageRef(tree, 'hidden', '', resolved)).toEqual({ kind: 'missing' });
    expect(pageRef(tree, 'asking', '', resolved)).toEqual({ kind: 'loading', label: '' });
    expect(pageRef(tree, '', '', resolved)).toEqual({ kind: 'missing' });
    expect(pageRef(null, 'row', '', resolved)).toEqual({ kind: 'loading', label: '' });
  });
});

describe('askablePagesOnly', () => {
  const uuid = '0b0f6c1e-3f55-4f0e-9d0e-1a2b3c4d5e6f';
  it('never sends an id that is no page id, so it cannot fail the batch of valid ids', async () => {
    const fetchTitles = vi.fn(async (ids: string[]) => ids.map((i) => page(i)));
    const ask = askablePagesOnly(fetchTitles);
    expect(await ask(['p-2', uuid])).toEqual([page(uuid)]);
    expect(fetchTitles).toHaveBeenCalledWith([uuid]);
    expect(await ask(['p-2'])).toEqual([]);
    expect(fetchTitles).toHaveBeenCalledTimes(1);
  });
});
