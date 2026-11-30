import { localCopyName, markUnsynced } from '../page/unsynced';
import { openRoom, type Room } from './room';

// The open rooms, per page (F2). A page's editor takes its room here and gives it back when it
// unmounts (another tab, a sidebar click, a closed tab): a room with edits it could still deliver
// stays open in the background until the room holds them, so leaving a page while offline loses
// nothing; then it closes and its IndexedDB copy is deleted. Taking a page again while its room is
// still open reuses it. A room that ended (no access, page deleted) closes at once, copy deleted.

type Live = { room: Room; users: number; off: () => void };
const live = new Map<string, Live>();
let owner: string | null = null;

/** The signed-in account: its rooms keep their local copies under its name. */
export function setRoomsOwner(uid: string | null) {
  if (uid === owner) return;
  for (const [pageId, l] of [...live]) if (l.users === 0) close(pageId, l);
  owner = uid;
}

export function acquireRoom(pageId: string): Room {
  const had = live.get(pageId);
  if (had) {
    had.users++;
    // Its presence was cleared when the last editor let go; the new editor's fields go on an empty state.
    if (had.room.provider.awareness.getLocalState() === null) had.room.provider.awareness.setLocalState({});
    return had.room;
  }
  const room = openRoom(pageId, owner ? { persistAs: localCopyName(owner, pageId) } : {});
  const entry: Live = { room, users: 1, off: () => {} };
  const follow = () => {
    markUnsynced(pageId, room.pending.get() && !room.ended.get());
    if (entry.users === 0 && (!room.pending.get() || room.ended.get())) close(pageId, entry);
  };
  const offPending = room.pending.subscribe(follow);
  const offEnded = room.ended.subscribe(follow);
  entry.off = () => {
    offPending();
    offEnded();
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
  if (!entry.room.pending.get() || entry.room.ended.get()) close(pageId, entry);
}

function close(pageId: string, entry: Live) {
  live.delete(pageId);
  entry.off();
  // Edits the room refuses (read-only now) stay on the device: a later visit with the right to
  // write sends them. Delivered ones, or an ended room's, need no copy.
  const keepLocal = entry.room.unsynced.get() && !entry.room.ended.get();
  markUnsynced(pageId, false);
  entry.room.destroy({ keepLocal });
}

/** Pages whose edits a closed window kept on this device: their rooms open in the background until delivered. */
export async function flushStoredRooms(pageIds: string[]): Promise<void> {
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
