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

/** Whether the copy `name` was made under another epoch than the room's `hello`. */
export const isStale = (name: string, hello: string): boolean => copyEpoch(name) !== hello;

/**
 * Opens the device copy once the room's epoch is known: `hello` resolves with it (null when the
 * room cannot be reached). A copy of another epoch is dropped first (`drop` deletes it) and the
 * notice is raised; then `open` brings the (possibly empty) copy into the document.
 */
export async function loadCopy(o: {
  name: string;
  hello: Promise<string | null>;
  /** Whether the device holds a copy of this page at all. */
  exists(): Promise<boolean>;
  drop(): Promise<void>;
  open(): Promise<void>;
  notice(): void;
}): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const epoch = await Promise.race([
    o.hello,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), EPOCH_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (epoch !== null && isStale(o.name, epoch)) {
    const had = await o.exists();
    if (had) await o.drop();
    dropCopyEpoch(o.name);
    if (had) o.notice();
  }
  if (epoch !== null) storeCopyEpoch(o.name, epoch);
  await o.open();
}

// The notice outlives the room that dropped the copy: a room opened in the background at the
// start-up flush closes once nothing waits in it, and the editor that opens the page afterwards
// has a room of its own. The notice waits here until an editor takes it.
const noticed = new Set<string>();
export const noticeDropped = (name: string) => void noticed.add(name);
export const hasNotice = (name: string) => noticed.has(name);
export const takeNotice = (name: string) => noticed.delete(name);
