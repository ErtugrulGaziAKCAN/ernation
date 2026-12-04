import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Changes, Tree } from '../src/api';
import {
  BLURRED_MS,
  backoffDelay,
  createTreeSync,
  FOCUSED_MS,
  MAX_BACKOFF_MS,
  type Activity,
  type SyncDeps,
} from '../src/shell/tree-sync';

const tree = (seq: number, epoch = 'e1'): Tree => ({ teamspaces: [], pages: [], favorites: [], shared: [], epoch, seq });
const noChanges = (seq: number, epoch = 'e1'): Changes => ({ epoch, seq, more: false, changes: [] });

function harness(overrides: Partial<SyncDeps> = {}, start: Activity = 'focused') {
  let activity: Activity = start;
  let listener: (() => void) | null = null;
  const trees: Tree[] = [];
  const deps: SyncDeps = {
    fetchTree: vi.fn(async () => tree(10)),
    fetchChanges: vi.fn(async (since: number) => noChanges(since)),
    onTree: (t) => trees.push(t),
    activity: () => activity,
    onActivityChange: (cb) => {
      listener = cb;
      return () => (listener = null);
    },
    random: () => 1,
    ...overrides,
  };
  const sync = createTreeSync(deps);
  return {
    deps,
    sync,
    trees,
    set(a: Activity) {
      activity = a;
      listener?.();
    },
  };
}

/** Let pending promise callbacks run. */
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('backoffDelay', () => {
  it('is the interval without failures, then interval * 2^n with jitter in [half, full], never under the interval, capped at 2 min', () => {
    expect(backoffDelay(0, FOCUSED_MS, () => 0.5)).toBe(FOCUSED_MS);
    expect(backoffDelay(1, FOCUSED_MS, () => 1)).toBe(20_000);
    expect(backoffDelay(1, FOCUSED_MS, () => 0)).toBe(FOCUSED_MS);
    expect(backoffDelay(2, FOCUSED_MS, () => 1)).toBe(40_000);
    expect(backoffDelay(10, FOCUSED_MS, () => 1)).toBe(MAX_BACKOFF_MS);
    expect(backoffDelay(10, FOCUSED_MS, () => 0)).toBe(MAX_BACKOFF_MS / 2);
    expect(backoffDelay(1, BLURRED_MS, () => 1)).toBe(MAX_BACKOFF_MS);
    expect(backoffDelay(1, BLURRED_MS, () => 0)).toBe(BLURRED_MS);
  });
});

describe('tree sync', () => {
  it('starts the changes cursor at the seq the tree came with (no log walk)', async () => {
    const h = harness();
    h.sync.start();
    await flush();
    expect(h.deps.fetchTree).toHaveBeenCalledTimes(1);
    expect(h.deps.fetchChanges).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(h.deps.fetchChanges).toHaveBeenCalledWith(10);
    h.sync.stop();
  });

  it('polls every 10 s while focused and every 60 s while visible without focus', async () => {
    const h = harness();
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS * 3);
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5000);
    h.set('visible'); // blur: no poll of its own, the next one waits 60 s from here
    await flush();
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(BLURRED_MS - 1);
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(BLURRED_MS);
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(5);
    h.sync.stop();
  });

  it('getting focus polls at once, then every 10 s again', async () => {
    const h = harness({}, 'visible');
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.deps.fetchChanges).not.toHaveBeenCalled();
    h.set('focused');
    await flush();
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it('never polls while hidden; becoming visible resets the backoff and polls at once', async () => {
    let failing = true;
    const fetchChanges = vi.fn(async (since: number) => {
      if (failing) throw new Error('offline');
      return noChanges(since);
    });
    const h = harness({ fetchChanges });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS + 20_000 + 40_000); // three failures, next wait 80 s
    expect(fetchChanges).toHaveBeenCalledTimes(3);
    h.set('hidden');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fetchChanges).toHaveBeenCalledTimes(3);
    failing = false;
    h.set('visible');
    await flush();
    expect(fetchChanges).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(BLURRED_MS);
    expect(fetchChanges).toHaveBeenCalledTimes(5);
    h.sync.stop();
  });

  it('the focus event that follows a visibility event is not a second poll', async () => {
    const h = harness({}, 'hidden');
    h.sync.start();
    await flush();
    h.set('visible');
    h.set('focused');
    await flush();
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(1);
    h.set('focused'); // already focused: no poll
    await flush();
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(h.deps.fetchChanges).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it('refetches the tree when changes arrive, and moves the cursor to that tree', async () => {
    const fetchChanges = vi.fn(async (since: number): Promise<Changes> =>
      since === 10 ? { epoch: 'e1', seq: 12, more: false, changes: [{ seq: 11, page_id: 'p', kind: 'create' }] } : noChanges(since),
    );
    const fetchTree = vi.fn().mockResolvedValueOnce(tree(10)).mockResolvedValue(tree(13));
    const h = harness({ fetchChanges, fetchTree });
    h.sync.start();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(fetchTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(fetchChanges).toHaveBeenLastCalledWith(13);
    h.sync.stop();
  });

  it('row, schema and computed changes do not refetch the tree; any other kind does', async () => {
    const quiet = (since: number, kinds: string[]): Changes => ({
      epoch: 'e1', seq: since + kinds.length, more: false, changes: kinds.map((kind, i) => ({ seq: since + i + 1, page_id: 'p', kind })),
    });
    const fetchChanges = vi.fn(async (since: number): Promise<Changes> =>
      since === 10 ? quiet(10, ['row', 'schema', 'computed']) : since === 13 ? quiet(13, ['row', 'update']) : noChanges(since),
    );
    const fetchTree = vi.fn().mockResolvedValueOnce(tree(10)).mockResolvedValue(tree(15));
    const h = harness({ fetchChanges, fetchTree });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    // Only database changes: no tree fetch, and the cursor moves past them.
    expect(fetchTree).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(fetchChanges).toHaveBeenLastCalledWith(13);
    // A batch with any other kind refetches.
    expect(fetchTree).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it('a page of only silent changes with more after it reads the next page at once', async () => {
    const page = (since: number, kinds: string[], more: boolean): Changes => ({
      epoch: 'e1', seq: since + kinds.length, more, changes: kinds.map((kind, i) => ({ seq: since + i + 1, page_id: 'p', kind })),
    });
    const fetchChanges = vi.fn(async (since: number): Promise<Changes> =>
      since === 10 ? page(10, ['row', 'row'], true) : since === 12 ? page(12, ['computed'], true) : since === 13 ? page(13, ['create'], false) : noChanges(since),
    );
    const fetchTree = vi.fn().mockResolvedValueOnce(tree(10)).mockResolvedValue(tree(14));
    const h = harness({ fetchChanges, fetchTree });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    // One poll: three pages back to back, the last one with a tree change refetches.
    expect(fetchChanges.mock.calls.map(([since]) => since)).toEqual([10, 12, 13]);
    expect(fetchTree).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it('stop() during a catch-up ends it before the next page', async () => {
    let h: ReturnType<typeof harness>;
    const fetchChanges = vi.fn(async (since: number): Promise<Changes> => {
      if (since >= 12) h.sync.stop(); // the second page arrives after stop()
      return { epoch: 'e1', seq: since + 2, more: true, changes: [{ seq: since + 1, page_id: 'p', kind: 'row' }, { seq: since + 2, page_id: 'p', kind: 'row' }] };
    });
    h = harness({ fetchChanges });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(fetchChanges.mock.calls.map(([since]) => since)).toEqual([10, 12]);
    await vi.advanceTimersByTimeAsync(FOCUSED_MS * 3);
    expect(fetchChanges).toHaveBeenCalledTimes(2);
  });

  it('refetches the tree when the epoch changes (the log was reset)', async () => {
    const fetchChanges = vi.fn(async () => noChanges(1, 'e2'));
    const fetchTree = vi.fn().mockResolvedValueOnce(tree(10)).mockResolvedValue(tree(1, 'e2'));
    const h = harness({ fetchChanges, fetchTree });
    h.sync.start();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(fetchTree).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it('backs off on failures (20 s, 40 s, 80 s … up to 2 min) and returns to 10 s after a success', async () => {
    let failing = true;
    const fetchChanges = vi.fn(async (since: number) => {
      if (failing) throw new Error('offline');
      return noChanges(since);
    });
    const h = harness({ fetchChanges });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS); // 1st failure
    expect(fetchChanges).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fetchChanges).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // 20 s later: 2nd failure
    expect(fetchChanges).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(40_000); // 3rd
    expect(fetchChanges).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(80_000 + MAX_BACKOFF_MS); // 4th, 5th (capped)
    expect(fetchChanges).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(MAX_BACKOFF_MS - 1);
    expect(fetchChanges).toHaveBeenCalledTimes(5);
    failing = false;
    await vi.advanceTimersByTimeAsync(1); // success
    expect(fetchChanges).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(fetchChanges).toHaveBeenCalledTimes(7);
    h.sync.stop();
  });

  it('a failed first tree load is retried with backoff too', async () => {
    const fetchTree = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(tree(10));
    const h = harness({ fetchTree });
    h.sync.start();
    await flush();
    expect(h.trees).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.trees).toHaveLength(1);
    h.sync.stop();
  });

  it('stops polling after stop()', async () => {
    const h = harness();
    h.sync.start();
    await flush();
    h.sync.stop();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS * 5);
    h.set('focused');
    await flush();
    expect(h.deps.fetchChanges).not.toHaveBeenCalled();
  });

  it('refresh() after an own write takes the cursor from the new tree and waits a full interval for the next poll', async () => {
    const fetchTree = vi.fn().mockResolvedValueOnce(tree(10)).mockResolvedValue(tree(11));
    const h = harness({ fetchTree });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS - 1000);
    await h.sync.refresh();
    expect(fetchTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(FOCUSED_MS - 1);
    expect(h.deps.fetchChanges).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.deps.fetchChanges).toHaveBeenCalledWith(11);
    h.sync.stop();
  });
});

describe('the Inbox sequence and the desktop shell (Plan 6 Task 7, P6-R3)', () => {
  it('hands the inbox number of every changes answer to onInbox, also when seq has not moved', async () => {
    const seen: number[] = [];
    let inbox = 3;
    const h = harness({ fetchChanges: vi.fn(async (since: number) => ({ ...noChanges(since), inbox })), onInbox: (n) => seen.push(n) });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    inbox = 4;
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(seen).toEqual([3, 4]);
    // Nothing else changed: no tree read past the first.
    expect(h.trees).toHaveLength(1);
    h.sync.stop();
  });

  it('in the desktop shell a hidden window polls every 60 s; on the web a hidden window does not poll', async () => {
    const web = harness({}, 'hidden');
    web.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(BLURRED_MS * 3);
    expect(web.deps.fetchChanges).not.toHaveBeenCalled();
    web.sync.stop();

    const desktop = harness({ desktop: true }, 'focused');
    desktop.sync.start();
    await flush();
    desktop.set('hidden');
    await vi.advanceTimersByTimeAsync(BLURRED_MS - 1);
    expect(desktop.deps.fetchChanges).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(desktop.deps.fetchChanges).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BLURRED_MS);
    expect(desktop.deps.fetchChanges).toHaveBeenCalledTimes(2);
    desktop.sync.stop();
  });

  it('a trash, restore, move or access change and an own masking write tell onMasking; a title change and an own plain write do not (review I1, N4)', async () => {
    const answers: Changes[] = [];
    const fetchChanges = vi.fn(async (since: number) => answers.shift() ?? noChanges(since));
    let masked = 0;
    const h = harness({ fetchChanges, fetchTree: vi.fn(async () => tree(10)), onMasking: () => masked++ });
    h.sync.start();
    await flush();
    answers.push({ epoch: 'e1', seq: 11, more: false, changes: [{ seq: 11, page_id: 'p', kind: 'update' }] });
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(masked).toBe(0);
    answers.push({ epoch: 'e1', seq: 12, more: false, changes: [{ seq: 12, page_id: 'p', kind: 'acl' }] });
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(masked).toBe(1);
    await h.sync.refresh(); // a create, rename or favorite
    expect(masked).toBe(1);
    await h.sync.refresh({ masking: true }); // a trash, share, move or membership change
    expect(masked).toBe(2);
    h.sync.stop();
  });

  it('onChanges fires for every poll that lists changes, silent kinds too (a row rename), and never for an empty poll (P5b-R46)', async () => {
    const answers: Changes[] = [];
    const fetchChanges = vi.fn(async (since: number) => answers.shift() ?? noChanges(since));
    let changed = 0;
    const h = harness({ fetchChanges, onChanges: () => changed++ });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(changed).toBe(0);
    answers.push({ epoch: 'e1', seq: 11, more: false, changes: [{ seq: 11, page_id: 'r', kind: 'row' }] });
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(changed).toBe(1);
    answers.push({ epoch: 'e1', seq: 12, more: false, changes: [{ seq: 12, page_id: 'p', kind: 'update' }] });
    await vi.advanceTimersByTimeAsync(FOCUSED_MS);
    expect(changed).toBe(2);
    h.sync.stop();
  });
});
