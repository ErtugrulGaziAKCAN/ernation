import type { Changes, Tree } from '../api';

// Keeps the sidebar tree fresh: GET /api/tree gives the tree with the change
// log's epoch and seq it was read at (R15); from there GET /api/changes?since
// is polled. A change, or a new epoch, means "refetch the tree" (and the
// cursor moves to that tree's seq), except database changes the sidebar does
// not show (TREE_SILENT_KINDS): those only move the cursor.
//
// How often (R23, D1 free plan: 100k requests and 5M rows read a day): every
// 10 s while the window has focus, every 60 s while it is visible without
// focus, never while it is hidden. Coming back (focus, or the page becoming
// visible) polls at once, and the user's own writes refetch the tree at once
// (refresh). Failures back off to min(interval · 2^n, 2 min) with jitter; a
// success or coming back resets that. The sidebar keeps polling; the Workspace
// DO pushes only database changes (P4-R5). Dependencies are passed in, so this
// is unit tested with fake timers.
//
// Every answer carries the caller's Inbox sequence (`inbox`, Plan 6 Task 7): it goes to `onInbox`,
// also when the log has not moved. In the desktop shell (P6-R3) a hidden window still polls,
// every 60 s, so new Inbox items can become system notifications; the web app stays silent while
// hidden (spec §9).

export const FOCUSED_MS = 10_000;
/**
 * Change kinds that never alter the sidebar: row values and bodies, database schemas and computed
 * results (Plan 4). Refetching the tree for them would cost a tree read per row edit (spec §12).
 */
/** Change-log pages one poll reads back to back while they hold only silent kinds (1,000 changes each). */
export const MAX_PAGES_PER_POLL = 20;
export const TREE_SILENT_KINDS: ReadonlySet<string> = new Set(['row', 'schema', 'computed']);
/**
 * Change kinds that can change what the reader may see (Plan 6 Task 7, review I1): the Inbox masks
 * at read time, so its count and open list are read again after them (they move no Inbox sequence).
 */
export const MASKING_KINDS: ReadonlySet<string> = new Set(['move', 'trash', 'restore', 'gone', 'acl']);
export const BLURRED_MS = 60_000;
export const MAX_BACKOFF_MS = 120_000;

/** focused: the window has focus; visible: on screen without focus; hidden: another tab, minimized or locked. */
export type Activity = 'focused' | 'visible' | 'hidden';

/** The wait between polls; `desktop`: the desktop shell, whose hidden window polls too (every BLURRED_MS). */
export const intervalFor = (a: Activity, desktop = false): number | null =>
  a === 'focused' ? FOCUSED_MS : a === 'visible' || desktop ? BLURRED_MS : null;

/** The wait before the next poll after `failures` failures in a row ("equal jitter": between half and all of the step). */
export function backoffDelay(failures: number, base: number = FOCUSED_MS, random: () => number = Math.random): number {
  if (failures <= 0) return base;
  const step = Math.min(base * 2 ** failures, MAX_BACKOFF_MS);
  return Math.max(base, Math.round(step / 2 + (random() * step) / 2));
}

export type SyncDeps = {
  fetchTree(): Promise<Tree>;
  fetchChanges(since: number): Promise<Changes>;
  onTree(tree: Tree): void;
  activity(): Activity;
  /** Calls `cb` when focus or visibility changes; returns the unsubscribe. */
  onActivityChange(cb: () => void): () => void;
  /** The caller's Inbox sequence of every changes answer (Plan 6 Task 7). */
  onInbox?(n: number): void;
  /**
   * The tree was read again after a change that can hide or show pages (MASKING_KINDS, a new
   * epoch) or after an own write (`refresh`): the Inbox reads its count again.
   */
  onMasking?(): void;
  /** A changes answer listed changes (silent kinds too: a row's rename is one): titles outside the tree are asked again (P5b-R46). */
  onChanges?(): void;
  /** The desktop shell: a hidden window polls every BLURRED_MS instead of not at all (P6-R3). */
  desktop?: boolean;
  random?: () => number;
};

export type TreeSync = {
  start(): void;
  stop(): void;
  /**
   * Refetch now (after an own write); calls made while one runs share one follow-up fetch.
   * `masking`: the write can hide or show pages (a trash, restore, move, share or membership
   * change), so the Inbox reads its count again (review N4: a create, rename or favorite does not).
   */
  refresh(opts?: { masking?: boolean }): Promise<void>;
};

export function createTreeSync(deps: SyncDeps): TreeSync {
  let cursor: { epoch: string; seq: number } | null = null;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let ticking = false;
  let loading: Promise<void> | null = null;
  let again = false;
  let stopActivity: (() => void) | null = null;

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

  const clear = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  /** Whether a hidden window stops polling (the web app; the desktop shell keeps polling). */
  const paused = () => !deps.desktop && deps.activity() === 'hidden';

  /** The next poll for the current activity (none while hidden on the web: coming back polls). */
  const scheduleNext = () => {
    clear();
    const base = intervalFor(deps.activity(), deps.desktop);
    if (!running || base === null) return;
    timer = setTimeout(tick, backoffDelay(failures, base, deps.random));
  };

  async function tick() {
    timer = undefined;
    if (!running || ticking) return;
    if (paused()) return;
    ticking = true;
    try {
      if (!cursor) await loadTree();
      else {
        // A page of only silent changes with more after it reads the next page at once (a burst
        // of row edits is caught up in one poll), up to MAX_PAGES_PER_POLL pages.
        for (let page = 1; ; page++) {
          const r = await deps.fetchChanges(cursor.seq);
          if (typeof r.inbox === 'number') deps.onInbox?.(r.inbox);
          if (r.changes.length > 0) deps.onChanges?.();
          if (r.epoch !== cursor.epoch || r.changes.some((ch) => !TREE_SILENT_KINDS.has(ch.kind))) {
            const masking = r.epoch !== cursor.epoch || r.changes.some((ch) => MASKING_KINDS.has(ch.kind));
            await loadTree();
            if (masking) deps.onMasking?.();
            break;
          }
          cursor.seq = Math.max(cursor.seq, r.seq);
          // stop() or a hidden window ends the catch-up between pages.
          if (!r.more || page >= MAX_PAGES_PER_POLL || !running || paused()) break;
        }
      }
      failures = 0;
    } catch {
      failures++;
    } finally {
      ticking = false;
    }
    scheduleNext();
  }

  const rank = { hidden: 0, visible: 1, focused: 2 } as const;
  let seen: Activity = 'hidden';

  const onActivity = () => {
    const a = deps.activity();
    const cameBack = rank[a] > rank[seen];
    seen = a;
    if (!running || ticking) return; // a running poll schedules the next one for the new activity
    if (a === 'hidden' && !deps.desktop) {
      clear();
      return;
    }
    // Losing focus only stretches the wait; coming back polls at once with a fresh backoff.
    // Focus and visibility events come in pairs: the second finds the activity already seen.
    if (!cameBack) {
      scheduleNext();
      return;
    }
    failures = 0;
    clear();
    void tick();
  };

  return {
    start() {
      if (running) return;
      running = true;
      stopActivity = deps.onActivityChange(onActivity);
      seen = deps.activity();
      void loadTree().then(
        () => scheduleNext(),
        () => {
          failures++;
          scheduleNext();
        },
      );
    },
    stop() {
      running = false;
      clear();
      stopActivity?.();
      stopActivity = null;
    },
    async refresh(opts = {}) {
      await loadTree();
      if (opts.masking) deps.onMasking?.();
      // The tree is as new as it gets: the next poll waits a full interval again.
      if (!ticking) scheduleNext();
    },
  };
}
