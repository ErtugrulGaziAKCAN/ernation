// The rooms epoch of a device copy (Plan 8 Task 5, F24). The room tells its `meta.rooms_epoch` in
// its hello; the copy's own epoch is kept beside it (localStorage, per copy name). A copy made
// under another epoch (the room was rolled back, reset or re-imported since) is deleted before
// it opens, so its old edits can never merge into the room. A copy with no stored epoch (made
// before this existed) counts as '0'.

const key = (name: string) => `ern.epoch.${name}`;

/** How long a copy waits for the room's hello before it opens anyway (offline: nothing will come). */
export const EPOCH_WAIT_MS = 2500;
/** Set when a stale copy was found after it opened: the page reloads, and the new start shows the notice. */
export const NOTICE_KEY = 'ern.epoch.notice';

export function copyEpoch(name: string): string {
  try {
    return localStorage.getItem(key(name)) ?? '0';
  } catch {
    return '0';
  }
}

export function storeCopyEpoch(name: string, epoch: string): void {
  try {
    localStorage.setItem(key(name), epoch);
  } catch {
    // Storage blocked: the copy counts as '0' next time.
  }
}

export function dropCopyEpoch(name: string): void {
  try {
    localStorage.removeItem(key(name));
  } catch {
    // nothing stored
  }
}

/** Whether the copy `name` was made under another epoch than the room's `hello` (no stamp = legacy = '0'). */
export const isStale = (name: string, hello: string): boolean => copyEpoch(name) !== hello;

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

const hasStamp = (name: string): boolean => {
  try {
    return localStorage.getItem(key(name)) !== null;
  } catch {
    return false;
  }
};

/**
 * A hello that arrives once the copy is open: the client remembers the epoch; a copy of the same
 * epoch is stamped with it again, any other is stale.
 */
export function hearHello(name: string, account: string | null, epoch: string): 'ok' | 'stale' {
  const stale = isStale(name, epoch);
  rememberEpoch(account, epoch);
  if (!stale) storeCopyEpoch(name, epoch);
  return stale ? 'stale' : 'ok';
}

/**
 * Opens the device copy once the room's epoch is known: `hello` resolves with it (null when the
 * room cannot be reached). A copy that was there before and has another epoch is dropped first
 * (`drop` deletes it) and the notice is raised; then `open` brings the (possibly empty) copy into
 * the document. A copy that is new is stamped with the epoch of the hello, or offline with the last
 * epoch this account's client saw; one that was there with no stamp is legacy and counts as '0'
 * (P8-R77, R77b).
 */
export async function loadCopy(o: {
  name: string;
  account?: string | null;
  hello: Promise<string | null>;
  /** Whether the device holds a copy of this page at all. */
  exists(): Promise<boolean>;
  drop(): Promise<void>;
  open(): Promise<void>;
  notice(): void;
}): Promise<void> {
  const had = await o.exists();
  const stamped = hasStamp(o.name);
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
  if (epoch === null && !had && !stamped && seen === null) epoch = await o.hello;
  if (epoch !== null) {
    if (had && isStale(o.name, epoch)) {
      await o.drop();
      dropCopyEpoch(o.name);
      o.notice();
    }
    storeCopyEpoch(o.name, epoch);
    rememberEpoch(o.account ?? null, epoch);
  } else if (!had && !stamped && seen !== null) {
    // Offline: the copy belongs to the last epoch this client saw.
    storeCopyEpoch(o.name, seen);
  }
  await o.open();
}

// The notice outlives the room that dropped the copy: a room opened in the background at the
// start-up flush closes once nothing waits in it, and the editor that opens the page afterwards
// has a room of its own. The notice waits here until an editor takes it.
const noticed = new Set<string>();
export const noticeDropped = (name: string) => void noticed.add(name);
export const hasNotice = (name: string) => noticed.has(name);
export const takeNotice = (name: string) => noticed.delete(name);
