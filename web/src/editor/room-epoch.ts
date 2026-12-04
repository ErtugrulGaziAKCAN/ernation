// The rooms epoch of a device copy (Plan 8 Task 5, F24). The room tells its `meta.rooms_epoch` in its
// hello and refuses (4410) a socket whose URL claims another one. The copy's own epoch is kept in the
// copy's IndexedDB database, in y-indexeddb's `custom` store beside the Yjs updates (N2), so it
// shares the copy's lifetime and storage: a copy that exists has its stamp or none (legacy = '0'),
// and a blocked or full localStorage can neither lose it nor make a reload loop. A copy made under
// another epoch is deleted before it opens, so its old edits can never merge into the room.

/** How long a copy waits for the room's hello before it opens anyway (offline: nothing will come). */
export const EPOCH_WAIT_MS = 2500;
/** sessionStorage: the copies dropped as stale whose notice the next start shows (one entry per copy). */
const NOTICES_KEY = 'ern.epoch.notices';
/** The key of the epoch stamp in the copy's `custom` object store. */
export const STAMP_KEY = 'rooms_epoch';

export type CopyPeek = { exists: boolean; stamp: string | null };

/**
 * Reads the device copy `name` without creating it: whether the database exists and the epoch it
 * is stamped with (null: none, a legacy copy). A database that does not exist is not created (the
 * open's upgrade is aborted). Without IndexedDB nothing exists.
 */
export function peekCopy(name: string): Promise<CopyPeek> {
  const none: CopyPeek = { exists: false, stamp: null };
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(name);
    } catch {
      return resolve(none);
    }
    req.onupgradeneeded = () => req.transaction?.abort(); // it did not exist: do not make it
    req.onerror = () => resolve(none);
    req.onsuccess = () => {
      const db = req.result;
      const done = (stamp: string | null) => {
        db.close();
        resolve({ exists: true, stamp });
      };
      try {
        // No Yjs stores: a leftover of an aborted open (some browsers keep the empty database). It is no copy.
        if (!db.objectStoreNames.contains('updates') || !db.objectStoreNames.contains('custom')) {
          db.close();
          try {
            indexedDB.deleteDatabase(name);
          } catch {
            // it stays; the next peek says the same
          }
          return resolve(none);
        }
        const get = db.transaction('custom', 'readonly').objectStore('custom').get(STAMP_KEY);
        get.onsuccess = () => done(typeof get.result === 'string' ? get.result : null);
        get.onerror = () => done(null);
      } catch {
        done(null);
      }
    };
  });
}

let staleHolds = 0;

/**
 * While this tab runs the owner's room reset (Settings, P8-R101 item 3), its own open rooms close with
 * 4410 too: a tab reload would end the reset's loop, so a stale page reopens in place (no copy) instead.
 * Returns the release; a second call of it does nothing.
 */
export function holdStaleReloads(): () => void {
  staleHolds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    staleHolds--;
  };
}

/** A page reloads for a 4410 at most once in this long, and at most `STALE_RELOAD_MAX` times in ten of these. */
export const STALE_RELOAD_WINDOW_MS = 60_000;
const STALE_RELOAD_MAX = 3;
const reloadsKey = (page: string) => `ern.epoch.reloads.${page}`;

/** The times this tab reloaded `page` for a 4410 (sessionStorage; empty when it is not available). */
function reloadsOf(page: string, now: number): number[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(reloadsKey(page)) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((t): t is number => typeof t === 'number' && now - t < STALE_RELOAD_WINDOW_MS * STALE_RELOAD_MAX * 3) : [];
  } catch {
    return [];
  }
}

/**
 * Whether this page may reload for a 4410 now. Two memories, either refuses: the history state
 * (survives the reload; the router keeps it) says the last reload was within a minute, and
 * sessionStorage, per page, says it already reloaded three times in ten minutes.
 */
export function shouldReloadForStale(now = Date.now(), page = ''): boolean {
  if (staleHolds > 0) return false;
  try {
    const at = (history.state as { ernStaleAt?: unknown } | null)?.ernStaleAt;
    if (typeof at === 'number' && now - at < STALE_RELOAD_WINDOW_MS) return false;
  } catch {
    // no history state to read
  }
  if (!page) return true;
  const times = reloadsOf(page, now);
  if (times.some((t) => now - t < STALE_RELOAD_WINDOW_MS)) return false;
  return times.filter((t) => now - t < STALE_RELOAD_WINDOW_MS * 10).length < STALE_RELOAD_MAX;
}

export function noteStaleReload(now = Date.now(), page = ''): void {
  try {
    history.replaceState({ ...((history.state as object | null) ?? {}), ernStaleAt: now }, '');
  } catch {
    // The history memory is gone; sessionStorage below still counts it.
  }
  if (!page) return;
  try {
    sessionStorage.setItem(reloadsKey(page), JSON.stringify([...reloadsOf(page, now), now]));
  } catch {
    // no session storage
  }
}

const lastKey = (account: string) => `ern.epoch.last.${account}`;

/** The last epoch any hello told this account's client (P8-R77), or null before it saw one. */
export function lastEpoch(account: string): string | null {
  try {
    return localStorage.getItem(lastKey(account));
  } catch {
    return null;
  }
}

export function rememberEpoch(account: string | null, epoch: string): void {
  if (!account) return;
  try {
    localStorage.setItem(lastKey(account), epoch);
  } catch {
    // Storage blocked: the memory starts over next time.
  }
}

/**
 * A hello judged against the epoch this document was loaded under (null: nothing loaded yet). It is
 * kept in memory by the room and never read from the shared stamp, which another tab may have
 * rewritten (review F1).
 */
export const judgeHello = (docEpoch: string | null, hello: string): 'ok' | 'stale' => (docEpoch !== null && docEpoch !== hello ? 'stale' : 'ok');

/**
 * Opens the device copy once the room's epoch is known: `hello` resolves with it (null when the
 * room cannot be reached). `peek` says whether the copy exists and its stamp (none = legacy = '0').
 * A copy that was there with another epoch is dropped first (`drop` deletes it) and the notice is
 * raised; then `open(epoch)` brings the (possibly empty) copy into the document and stamps it with
 * `epoch`: the hello's, offline the copy's own, a new copy's the last epoch this account's client
 * saw. A new copy with no epoch known yet waits for the first hello (P8-R77, R77b). The epoch the
 * copy opens with is handed over, never read back from storage (N2).
 */
export async function loadCopy(o: {
  name: string;
  account?: string | null;
  hello: Promise<string | null>;
  peek(): Promise<CopyPeek>;
  drop(): Promise<void>;
  open(epoch: string): Promise<void>;
  notice(): void;
}): Promise<void> {
  const { exists, stamp } = await o.peek();
  const own = stamp ?? '0';
  const seen = o.account ? lastEpoch(o.account) : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let epoch = await Promise.race([
    o.hello,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), EPOCH_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  // A new copy with no epoch known yet cannot be stamped: it opens (and saves) only once the first
  // hello says which epoch it belongs to. It never adopts one at open time (P8-R77b).
  if (epoch === null && !exists && seen === null) epoch = await o.hello;
  let use: string;
  if (epoch !== null) {
    if (exists && own !== epoch) {
      await o.drop();
      o.notice();
    }
    use = epoch;
    rememberEpoch(o.account ?? null, epoch);
  } else {
    use = exists ? own : seen!; // offline: the copy keeps its own epoch
  }
  await o.open(use);
}

// The notice outlives the room that dropped the copy: a room opened in the background at the
// start-up flush closes once nothing waits in it, and the editor that opens the page afterwards
// has a room of its own. The notice waits here until an editor takes it.
const noticed = new Set<string>();
export const noticeDropped = (name: string) => void noticed.add(name);
export const hasNotice = (name: string) => noticed.has(name);
export const takeNotice = (name: string) => noticed.delete(name);

const noticeNames = (): string[] => {
  try {
    const v = JSON.parse(sessionStorage.getItem(NOTICES_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};
const writeNoticeNames = (names: string[]) => {
  try {
    if (names.length) sessionStorage.setItem(NOTICES_KEY, JSON.stringify(names));
    else sessionStorage.removeItem(NOTICES_KEY);
  } catch {
    // no session storage: no notice after the reload
  }
};
/** The copy `name` was dropped as stale; its notice shows at the next start. */
export const addNoticeName = (name: string) => writeNoticeNames([...new Set([...noticeNames(), name])]);
/** Whether the next start owes the copy `name` its notice (taken once). */
export function takeNoticeName(name: string): boolean {
  const names = noticeNames();
  if (!names.includes(name)) return false;
  writeNoticeNames(names.filter((n) => n !== name));
  return true;
}

/**
 * A document found stale (the room closed it with 4410, or a hello disagreed): the socket is cut
 * first, then the device copy is closed and deleted with its stamp, the notice is kept for the next
 * start and `markStale` tells whoever holds the room. Once.
 */
export function createStale(o: {
  name: string | null;
  disconnect(): void;
  closeLocal(): Promise<void>;
  deleteCopy(): Promise<void>;
  markStale(): void;
}): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    o.disconnect();
    void (async () => {
      await o.closeLocal().catch(() => undefined);
      if (o.name) {
        await o.deleteCopy();
        addNoticeName(o.name);
      }
      o.markStale();
    })();
  };
}

/** The wait before the next try after the room could not read its epoch (close 1011): 1 s, doubling, up to 30 s. */
export const backoffMs = (failures: number): number => Math.min(1000 * 2 ** (failures - 1), 30_000);

/**
 * The retries after a 1011 close. The socket was accepted before the room failed, so the library
 * counts it as a success and would retry every 100 ms: its own retry is switched off (`shouldConnect`)
 * and this one runs on the backoff until a hello arrives (`ok`).
 */
export function createRetry(provider: { shouldConnect: boolean; connect(): unknown }, alive: () => boolean): { failed(): void; ok(): void } {
  let failures = 0;
  return {
    failed() {
      failures++;
      provider.shouldConnect = false;
      setTimeout(() => {
        if (alive()) void provider.connect();
      }, backoffMs(failures));
    },
    ok() {
      failures = 0;
    },
  };
}
