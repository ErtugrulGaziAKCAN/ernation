import { deleteCopy, forgetRecovery, keepForRecovery, legacyCopyNames, localCopyName, markUnsynced, recoveryCopyOf, storedUnsynced, whileUnused } from '../page/unsynced';
import { openRoom, readCopyUpdates, type Room } from './room';

// The open rooms, per page (F2). A page's editor takes its room here and gives it back when it
// unmounts (another tab, a sidebar click, a closed tab): a room with edits it could still deliver
// stays open in the background until the room holds them, so leaving a page while offline loses
// nothing; then it closes and its IndexedDB copy is deleted. Taking a page again while its room is
// still open reuses it. A room that ended (no access, page deleted) closes at once, copy deleted; one
// that ended for an update (this editor is older than the room's schema, P6-R77) closes at once and
// keeps its copy and mark untouched: the reloaded bundle opens the room again and sends them.
//
// The copy is shared by every tab of this browser that has the page open, and a tab's document
// holds only what it loaded and typed: another tab's edits written to the copy later (typed offline,
// that tab then closed) are not in it. So a room is done with its copy, and its mark (page/unsynced.ts)
// is cleared, only once it has read the copy again into its document and the room confirmed that
// (P6-R75): a read that brings anything new makes the document unsynced, the room sends it and
// waits for the room's answer, then reads the copy once more.
//
// Copies are named with the editor schema version (P6-R79 A). A copy an older editor wrote under its
// own name (`legacyCopyNames`) is never merged into a room or a live document (P6-R80): that editor
// deleted whatever it could not show, and part of such a change leaves blocks a newer editor cannot
// build (it then deletes them whole, comments and buttons included). When this tab opens the page's
// room: an old copy of a page the unsynced mark names is kept, read-only, for recovery (the page's
// notice opens it, LegacyCopyView.tsx; "Sil" deletes it with the mark); any other is deleted unread.

type Live = {
  room: Room;
  users: number;
  off: () => void;
  unlock: () => Promise<void>;
  name: string | null;
  loaded: boolean;
  /** The copy was read again with nothing new since the room last confirmed every edit (`settle`). */
  settled: boolean;
  /** A read of the copy is running. */
  settling: boolean;
  /** This room holds a mark: it took one over or had edits of its own. */
  marked: boolean;
  /** The copy could not be read again: it is kept, with its mark. */
  keep: boolean;
  /** Brings the mark up to the room's state and closes an unused room that is done. */
  follow: () => void;
};
const live = new Map<string, Live>();
let owner: string | null = null;

/** How live-rooms reaches the copies older editors wrote (IndexedDB; tests put a stand-in). */
export type LegacyCopyIo = {
  /** Of `names`, those that exist. */
  existing(names: string[]): Promise<string[]>;
  /** The copy's updates (y-indexeddb's `updates` store), read without opening it as a live copy. */
  read(name: string): Promise<Uint8Array[]>;
  remove(name: string): Promise<void>;
  /** Runs `fn` under the copy's exclusive lock; false when another tab has it open (or without Web Locks). */
  exclusive(name: string, fn: () => Promise<void>): Promise<boolean>;
};

function openExisting(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let created = false;
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => void (created = true);
    req.onsuccess = () => {
      const db = req.result;
      if (!created && db.objectStoreNames.contains('updates')) return resolve(db);
      db.close();
      // Opening made an empty database: it goes again.
      void deleteCopy(name).then(() => resolve(null));
    };
    req.onerror = () => reject(req.error);
  });
}

const idbLegacyIo: LegacyCopyIo = {
  async existing(names) {
    if (typeof indexedDB === 'undefined') return [];
    const listed = await indexedDB.databases?.().catch(() => null);
    if (listed) return names.filter((n) => listed.some((d) => d.name === n));
    const out: string[] = [];
    for (const n of names) {
      const db = await openExisting(n);
      if (db) {
        db.close();
        out.push(n);
      }
    }
    return out;
  },
  async read(name) {
    const db = await openExisting(name);
    if (!db) return [];
    try {
      return (await readCopyUpdates(db, null)).updates;
    } finally {
      db.close();
    }
  },
  remove: deleteCopy,
  exclusive: (name, fn) => whileUnused(name, fn),
};
let legacyIo: LegacyCopyIo = idbLegacyIo;

/** Tests: a stand-in for IndexedDB's legacy copies (null: the real one). */
export function setLegacyCopyIo(io: LegacyCopyIo | null) {
  legacyIo = io ?? idbLegacyIo;
}

/**
 * P6-R80: the copies older editors wrote of `pageId` for account `uid`. Of a page the unsynced mark
 * named when its room opened (`marked`), each is kept for recovery; one already kept stays; any other
 * holds nothing unsent and is deleted (under its lock: never while another tab has it open). Never read.
 */
export async function checkLegacyCopies(uid: string, pageId: string, marked: boolean): Promise<void> {
  try {
    for (const name of await legacyIo.existing(legacyCopyNames(uid, pageId))) {
      if (marked || recoveryCopyOf(pageId) === name) keepForRecovery(uid, pageId, name);
      else await legacyIo.exclusive(name, () => legacyIo.remove(name));
    }
  } catch {
    // IndexedDB refused: nothing deleted; the next opening looks again.
  }
}

/** The page's old copy kept for recovery: read for the recovery view (its own document, never a room's). */
export const readRecoveryCopy = (name: string) => legacyIo.read(name);

/** "Sil" in the recovery view: the old copy is deleted, and the page leaves the list and its unsynced mark. */
export async function discardRecoveryCopy(pageId: string): Promise<void> {
  const name = recoveryCopyOf(pageId);
  if (name) await legacyIo.remove(name);
  forgetRecovery(pageId);
}

/** The signed-in account: its rooms keep their local copies under its name. */
export function setRoomsOwner(uid: string | null) {
  if (uid === owner) return;
  // Another account: its copies stay, unconfirmed (its next start sends what they hold).
  for (const [pageId, l] of [...live]) if (l.users === 0) close(pageId, l, { keep: true });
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
  const entry: Live = { room, users: 1, off: () => {}, unlock: lock?.release ?? (() => Promise.resolve()), name, loaded: false, settled: false, settling: false, marked: false, keep: false, follow: () => {} };
  // A copy the account's marker names (a window closed before the room confirmed its edits): this
  // room takes the mark over, pending until the copy is in the document. Then the mark follows the
  // room's own edits, so it is cleared even when the copy holds nothing the room lacks (the room
  // had them already): that copy makes no update, and the mark would otherwise stay for good.
  const stored = owner !== null && storedUnsynced(owner, pageId);
  entry.marked = stored;
  // An older editor's copy of this page (P6-R80): kept for recovery when the page was marked, else deleted.
  if (owner !== null && name !== null) void checkLegacyCopies(owner, pageId, stored);
  const follow = () => {
    // The tab reloads for the new editor: the mark stays as it is, for the reloaded bundle.
    if (room.ended.get() === 'update') return closeIfDone(pageId, entry);
    // A stale room (closed with 4410, Plan 8) is as an ended one: its copy is dropped, its edits doomed.
    const ended = !!room.ended.get() || !!room.stale.get();
    const own = room.pending.get() && !ended;
    if (own) {
      entry.marked = true;
      entry.settled = false;
    }
    // A mark stays until the copy is loaded and, once nothing waits, read again with nothing new.
    const pending = own || (entry.marked && !entry.settled && !ended);
    // Only the room's own edits are at risk: a copy not loaded or read again yet stays on the device with its mark.
    markUnsynced(pageId, { pending, atRisk: own && room.status.get() !== 'synced' });
    if (!own && !ended && entry.loaded && !entry.settled && entry.marked) void settle(pageId, entry);
    closeIfDone(pageId, entry);
  };
  entry.follow = follow;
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
  if (stored) follow();
  return room;
}

/** The editor let go of the page's room: it closes now unless edits still wait to be delivered. */
export function releaseRoom(pageId: string) {
  const entry = live.get(pageId);
  if (!entry || --entry.users > 0) return;
  // Nobody shows it: this browser's cursor leaves the page.
  entry.room.provider.awareness.setLocalState(null);
  // Another tab may have written the copy since it was last read: read again before it goes.
  entry.settled = false;
  closeIfDone(pageId, entry);
}

/**
 * Nobody shows it, the device's copy is loaded and nothing waits to be delivered (or it ended): it
 * closes, once the copy was read again with nothing new (`settle`; the read starts here when due).
 */
function closeIfDone(pageId: string, entry: Live) {
  if (live.get(pageId) !== entry || entry.users > 0) return;
  // A stale room (the room closed it with 4410) has nothing left to deliver: its edits are doomed.
  const end = entry.room.ended.get();
  if (end || entry.room.stale.get()) return close(pageId, entry, { keep: end === 'update' });
  if (entry.room.pending.get()) return;
  if (!entry.loaded) {
    // Given back before its copy opened (the copy waits for the room's first hello, which a page that is
    // being left or deleted never gets): with no mark naming edits on the device there is nothing to
    // deliver, so the room closes now (its copy stays as it is) instead of reconnecting to a page that may be gone.
    if (!entry.marked) close(pageId, entry);
    return;
  }
  if (entry.settled || entry.keep) close(pageId, entry);
  else void settle(pageId, entry);
}

/**
 * Reads the copy again into the room's document (P6-R75). Anything new (another tab's edits written
 * since) makes the document unsynced: the room sends it, and `follow` reads again once the room
 * confirmed it. Nothing new, with every edit confirmed: settled, so the mark clears and an unused
 * room closes. A read that fails keeps the copy and its mark (the next start sends what it holds).
 */
async function settle(pageId: string, entry: Live) {
  if (entry.settling) return;
  entry.settling = true;
  try {
    await entry.room.rereadLocal();
  } catch {
    entry.keep = true;
  } finally {
    entry.settling = false;
  }
  if (live.get(pageId) !== entry || entry.room.ended.get()) return;
  if (entry.keep) return closeIfDone(pageId, entry);
  // New edits the room can take (or typing meanwhile): pending again, and `follow` comes back once
  // the room holds them. New ones it refuses (read-only) leave it settled: the copy is kept for them.
  if (entry.room.pending.get()) return;
  entry.settled = true;
  entry.follow();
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

function close(pageId: string, entry: Live, opts: { keep?: boolean } = {}) {
  live.delete(pageId);
  entry.off();
  // Edits the room refuses (read-only now) stay on the device: a later visit with the right to
  // write sends them. Delivered ones (the copy read again and confirmed: `settled`), or an ended
  // room's, need no copy. A copy not read again (or that could not be) stays, with its mark.
  // A stale room's copy (4410, Plan 8) is dropped whatever it holds, and so is its mark.
  const ended = !!entry.room.ended.get();
  const stale = !!entry.room.stale.get();
  const keepLocal = !stale && (opts.keep || entry.keep || !entry.loaded || (!ended && (entry.room.keepsLocal() || !entry.settled)));
  if (stale || (!entry.keep && !opts.keep)) markUnsynced(pageId, { pending: false, atRisk: false });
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
