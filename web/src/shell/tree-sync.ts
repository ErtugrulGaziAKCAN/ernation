import type { Changes, Tree } from '../api';

// Keeps the sidebar tree fresh: GET /api/tree gives the tree with the change
// log's epoch and seq it was read at (R15); from there GET /api/changes?since
// is polled every 2 s while the page is visible. Any change, or a new epoch,
// means "refetch the tree" (and the cursor moves to that tree's seq). Failures
// back off to min(2 s · 2^n, 60 s) with jitter; a success or the page becoming
// visible again resets that. Dependencies are passed in, so this is unit tested
// with fake timers.

export const POLL_MS = 2000;
export const MAX_BACKOFF_MS = 60_000;

/** The wait before the next poll after `failures` failures in a row ("equal jitter": between half and all of the step). */
export function backoffDelay(failures: number, random: () => number = Math.random): number {
  if (failures <= 0) return POLL_MS;
  const step = Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS);
  return Math.round(step / 2 + (random() * step) / 2);
}

export type SyncDeps = {
  fetchTree(): Promise<Tree>;
  fetchChanges(since: number): Promise<Changes>;
  onTree(tree: Tree): void;
  isVisible(): boolean;
  onVisibilityChange(cb: () => void): () => void;
  random?: () => number;
};

export type TreeSync = {
  start(): void;
  stop(): void;
  /** Refetch now (after an own write); calls made while one runs share one follow-up fetch. */
  refresh(): Promise<void>;
};

export function createTreeSync(deps: SyncDeps): TreeSync {
  let cursor: { epoch: string; seq: number } | null = null;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let ticking = false;
  let loading: Promise<void> | null = null;
  let again = false;
  let stopVisibility: (() => void) | null = null;

  const loadTree = (): Promise<void> => {
    if (loading) {
      again = true;
      return loading;
    }
    loading = (async () => {
      try {
        do {
          again = false;
          const tree = await deps.fetchTree();
          // A tree read later never moves the cursor back.
          if (!cursor || cursor.epoch !== tree.epoch || tree.seq > cursor.seq) cursor = { epoch: tree.epoch, seq: tree.seq };
          deps.onTree(tree);
        } while (again);
      } finally {
        loading = null;
      }
    })();
    return loading;
  };

  const schedule = (ms: number) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = running ? setTimeout(tick, ms) : undefined;
  };

  async function tick() {
    timer = undefined;
    if (!running || ticking) return;
    if (!deps.isVisible()) {
      schedule(POLL_MS);
      return;
    }
    ticking = true;
    try {
      if (!cursor) await loadTree();
      else {
        const r = await deps.fetchChanges(cursor.seq);
        if (r.epoch !== cursor.epoch || r.changes.length > 0 || r.more) await loadTree();
        else cursor.seq = Math.max(cursor.seq, r.seq);
      }
      failures = 0;
    } catch {
      failures++;
    } finally {
      ticking = false;
    }
    schedule(backoffDelay(failures, deps.random));
  }

  const onVisibility = () => {
    if (!running || !deps.isVisible()) return;
    failures = 0;
    if (ticking) return; // the running tick schedules the next one
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    void tick();
  };

  return {
    start() {
      if (running) return;
      running = true;
      stopVisibility = deps.onVisibilityChange(onVisibility);
      void loadTree().then(
        () => schedule(POLL_MS),
        () => {
          failures++;
          schedule(backoffDelay(failures, deps.random));
        },
      );
    },
    stop() {
      running = false;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      stopVisibility?.();
      stopVisibility = null;
    },
    refresh: () => loadTree(),
  };
}
