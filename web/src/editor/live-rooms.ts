import { deleteCopy, localCopyName, markUnsynced, whileUnused } from '../page/unsynced';
import { openRoom, type Room } from './room';

// The open rooms, per page (F2). A page's editor takes its room here and gives it back when it
// unmounts (another tab, a sidebar click, a closed tab): a room with edits it could still deliver
// stays open in the background until the room holds them, so leaving a page while offline loses
// nothing; then it closes and its IndexedDB copy is deleted. Taking a page again while its room is
// still open reuses it. A room that ended (no access, page deleted) closes at once, copy deleted.

type Live = { room: Room; users: number; off: () => void; unlock: () => Promise<void>; name: string | null; loaded: boolean };
const live = new Map<string, Live>();
let owner: string | null = null;

/** The signed-in account: its rooms keep their local copies under its name. */
export function setRoomsOwner(uid: string | null) {
  if (uid === owner) return;
  for (const [pageId, l] of [...live]) if (l.users === 0) close(pageId, l);
  owner = uid;
}

/** Pages whose next room opens without a device copy (a second 4410 within a minute, room-epoch.ts). */
const fresh = new Set<string>();
export const openFresh = (pageId: string) => void fresh.add(pageId);

export function acquireRoom(pageId: string): Room {
  const had = live.get(pageId);
  if (had) {
    had.users++;
    // Its presence was cleared when the last editor let go; the new editor's fields go on an empty state.
    if (had.room.provider.awareness.getLocalState() === null) had.room.provider.awareness.setLocalState({});
    return had.room;
  }
  const name = owner && !fresh.delete(pageId) ? localCopyName(owner, pageId) : null;
  // The copy opens once this tab holds its shared lock, so no other tab deletes it meanwhile.
  const lock = name ? holdShared(name) : null;
  const room = openRoom(pageId, name ? { persistAs: name, ready: lock!.granted, account: owner } : {});
  const entry: Live = { room, users: 1, off: () => {}, unlock: lock?.release ?? (() => Promise.resolve()), name, loaded: false };
  const follow = () => {
    const pending = room.pending.get() && !room.ended.get() && !room.stale.get();
    markUnsynced(pageId, { pending, atRisk: room.status.get() !== 'synced' });
    closeIfDone(pageId, entry);
  };
  // Until the device's copy is in the document nothing is known about its edits: the room stays.
  void room.loaded
    .catch(() => undefined)
    .then(() => {
      entry.loaded = true;
      follow();
    });
  const offs = [room.pending.subscribe(follow), room.ended.subscribe(follow), room.status.subscribe(follow), room.stale.subscribe(follow)];
  entry.off = () => {
    for (const off of offs) off();
  };
  live.set(pageId, entry);
  return room;
}

/** The editor let go of the page's room: it closes now unless edits still wait to be delivered. */
export function releaseRoom(pageId: string) {
  const entry = live.get(pageId);
  if (!entry || --entry.users > 0) return;
  // Nobody shows it: this browser's cursor leaves the page.
  entry.room.provider.awareness.setLocalState(null);
  closeIfDone(pageId, entry);
}

/** Nobody shows it, the device's copy is loaded and nothing waits to be delivered (or it ended): it closes. */
function closeIfDone(pageId: string, entry: Live) {
  if (live.get(pageId) !== entry || entry.users > 0) return;
  // A stale room (the room closed it with 4410) has nothing left to deliver: its edits are doomed.
  if (entry.room.ended.get() || entry.room.stale.get() || (entry.loaded && !entry.room.pending.get())) close(pageId, entry);
}

/**
 * A shared Web Lock on the local copy while its room is open: every tab that has the copy open
 * holds one, and a copy is deleted or sent by another tab only under the exclusive lock
 * (page/unsynced.ts `whileUnused`), so a tab never deletes a copy another tab is writing.
 * `granted` resolves once held (at once without Web Locks); `release` resolves once the lock is
 * really free again (a deletion asked for right after would otherwise find this tab's own lock).
 */
function holdShared(name: string): { granted: Promise<void>; release: () => Promise<void> } {
  let free = () => {};
  const held = new Promise<void>((r) => (free = r));
  if (typeof navigator === 'undefined' || !navigator.locks) return { granted: Promise.resolve(), release: async () => free() };
  let grant = () => {};
  const granted = new Promise<void>((r) => (grant = r));
  const done = navigator.locks
    .request(name, { mode: 'shared' }, () => {
      grant();
      return held;
    })
    .then(
      () => undefined,
      () => grant(),
    );
  return {
    granted,
    release: () => {
      free();
      return done;
    },
  };
}

function close(pageId: string, entry: Live) {
  live.delete(pageId);
  entry.off();
  // Edits the room refuses (read-only now) stay on the device: a later visit with the right to
  // write sends them. Delivered ones, or an ended room's, need no copy.
  const keepLocal = !entry.room.stale.get() && (!entry.loaded || (entry.room.keepsLocal() && !entry.room.ended.get()));
  markUnsynced(pageId, { pending: false, atRisk: false });
  entry.room.destroy();
  const unlocked = entry.unlock();
  // A copy nobody needs goes, unless another tab still has it open.
  const name = entry.name;
  if (!keepLocal && name) void unlocked.then(() => whileUnused(name, () => deleteCopy(name)));
}

/** Pages whose edits a closed window kept on this device: their rooms open in the background until delivered. */
export async function flushStoredRooms(uid: string, pageIds: string[]): Promise<void> {
  setRoomsOwner(uid);
  await Promise.all(
    pageIds.map(async (id) => {
      if (live.has(id)) return;
      const room = acquireRoom(id);
      // Let go only once the copy is in the document: its edits are then pending until delivered.
      await room.loaded.catch(() => undefined);
      releaseRoom(id);
    }),
  );
}

/** Whether the page's room is open (tests). */
export const isLive = (pageId: string) => live.has(pageId);
