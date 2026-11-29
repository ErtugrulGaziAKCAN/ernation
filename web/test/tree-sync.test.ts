import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Changes, Tree } from '../src/api';
import { backoffDelay, createTreeSync, MAX_BACKOFF_MS, POLL_MS, type SyncDeps } from '../src/shell/tree-sync';

const tree = (seq: number, epoch = 'e1'): Tree => ({ teamspaces: [], pages: [], favorites: [], shared: [], epoch, seq });
const noChanges = (seq: number, epoch = 'e1'): Changes => ({ epoch, seq, more: false, changes: [] });

function harness(overrides: Partial<SyncDeps> = {}) {
  let visible = true;
  let visListener: (() => void) | null = null;
  const trees: Tree[] = [];
  const deps: SyncDeps = {
    fetchTree: vi.fn(async () => tree(10)),
    fetchChanges: vi.fn(async (since: number) => noChanges(since)),
    onTree: (t) => trees.push(t),
    isVisible: () => visible,
    onVisibilityChange: (cb) => {
      visListener = cb;
      return () => (visListener = null);
    },
    random: () => 1,
    ...overrides,
  };
  const sync = createTreeSync(deps);
  return {
    deps,
    sync,
    trees,
    setVisible(v: boolean) {
      visible = v;
      visListener?.();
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
  it('is the poll interval without failures, then 2 s * 2^n with jitter in [half, full], capped at 60 s', () => {
    expect(backoffDelay(0, () => 0.5)).toBe(POLL_MS);
    expect(backoffDelay(1, () => 1)).toBe(4000);
    expect(backoffDelay(1, () => 0)).toBe(2000);
    expect(backoffDelay(3, () => 1)).toBe(16000);
    expect(backoffDelay(10, () => 1)).toBe(MAX_BACKOFF_MS);
    expect(backoffDelay(10, () => 0)).toBe(MAX_BACKOFF_MS / 2);
  });
});

describe('tree sync', () => {
  it('starts the changes cursor at the seq the tree came with (no log walk)', async () => {
    const h = harness();
    h.sync.start();
    await flush();
    expect(h.deps.fetchTree).toHaveBeenCalledTimes(1);
    expect(h.deps.fetchChanges).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(h.deps.fetchChanges).toHaveBeenCalledWith(10);
    h.sync.stop();
  });

  it('refetches the tree when changes arrive, and moves the cursor to that tree', async () => {
    const fetchChanges = vi.fn(async (since: number): Promise<Changes> =>
      since === 10 ? { epoch: 'e1', seq: 12, more: false, changes: [{ seq: 11, page_id: 'p', kind: 'create' }] } : noChanges(since),
    );
    const fetchTree = vi.fn().mockResolvedValueOnce(tree(10)).mockResolvedValue(tree(13));
    const h = harness({ fetchChanges, fetchTree });
    h.sync.start();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fetchTree).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fetchChanges).toHaveBeenLastCalledWith(13);
    h.sync.stop();
  });

  it('refetches the tree when the epoch changes (the log was reset)', async () => {
    const fetchChanges = vi.fn(async () => noChanges(1, 'e2'));
    const fetchTree = vi.fn().mockResolvedValueOnce(tree(10)).mockResolvedValue(tree(1, 'e2'));
    const h = harness({ fetchChanges, fetchTree });
    h.sync.start();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fetchTree).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });

  it('backs off on failures (4 s, 8 s, 16 s … up to 60 s) and returns to 2 s after a success', async () => {
    let failing = true;
    const fetchChanges = vi.fn(async (since: number) => {
      if (failing) throw new Error('offline');
      return noChanges(since);
    });
    const h = harness({ fetchChanges });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_MS); // 1st failure
    expect(fetchChanges).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3999);
    expect(fetchChanges).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); // 4 s later: 2nd failure
    expect(fetchChanges).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(8000); // 3rd
    expect(fetchChanges).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(16000 + 32000 + 60000); // 4th, 5th, 6th (capped)
    expect(fetchChanges).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(59999);
    expect(fetchChanges).toHaveBeenCalledTimes(6);
    failing = false;
    await vi.advanceTimersByTimeAsync(1); // success
    expect(fetchChanges).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fetchChanges).toHaveBeenCalledTimes(8);
    h.sync.stop();
  });

  it('a failed first tree load is retried with backoff too', async () => {
    const fetchTree = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(tree(10));
    const h = harness({ fetchTree });
    h.sync.start();
    await flush();
    expect(h.trees).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(4000);
    expect(h.trees).toHaveLength(1);
    h.sync.stop();
  });

  it('does not poll while hidden; becoming visible resets the backoff and polls at once', async () => {
    let failing = true;
    const fetchChanges = vi.fn(async (since: number) => {
      if (failing) throw new Error('offline');
      return noChanges(since);
    });
    const h = harness({ fetchChanges });
    h.sync.start();
    await flush();
    await vi.advanceTimersByTimeAsync(POLL_MS + 4000 + 8000); // three failures, next wait 16 s
    expect(fetchChanges).toHaveBeenCalledTimes(3);
    h.setVisible(false);
    await vi.advanceTimersByTimeAsync(120000);
    expect(fetchChanges).toHaveBeenCalledTimes(3);
    failing = false;
    h.setVisible(true);
    await flush();
    expect(fetchChanges).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(fetchChanges).toHaveBeenCalledTimes(5);
    h.sync.stop();
  });

  it('stops polling after stop()', async () => {
    const h = harness();
    h.sync.start();
    await flush();
    h.sync.stop();
    await vi.advanceTimersByTimeAsync(POLL_MS * 5);
    expect(h.deps.fetchChanges).not.toHaveBeenCalled();
  });

  it('refresh() after an own write takes the cursor from the new tree, so the write is not fetched twice', async () => {
    const fetchTree = vi.fn().mockResolvedValueOnce(tree(10)).mockResolvedValue(tree(11));
    const h = harness({ fetchTree });
    h.sync.start();
    await flush();
    await h.sync.refresh();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(h.deps.fetchChanges).toHaveBeenCalledWith(11);
    expect(fetchTree).toHaveBeenCalledTimes(2);
    h.sync.stop();
  });
});
