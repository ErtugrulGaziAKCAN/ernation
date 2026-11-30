import { useSyncExternalStore } from 'react';

// Pages with edits the room does not hold yet (F2), for the shell: the leave guard asks before
// the page goes away, and the window asks before it closes (`beforeunload`; the desktop app shows
// its own dialog for it). No Yjs here: the shell stays out of the editor chunk. live-rooms.ts
// sets the pages; the list also stays in localStorage per account, so the next start sends the
// edits a closed window kept on this device (`startUnsyncedFlush`) and deletes copies nobody needs.

const pages = new Set<string>();
const listeners = new Set<() => void>();
let owner: string | null = null;
let version = 0;

const markerKey = (uid: string) => `ern.unsynced.${uid}`;
/** The IndexedDB database of a page's local copy (live-rooms.ts), per account. */
export const localCopyName = (uid: string, pageId: string) => `ern-page-${uid}-${pageId}`;

function readMarker(uid: string): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(markerKey(uid)) ?? '[]') as unknown;
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeMarker(uid: string, ids: Set<string>) {
  try {
    if (ids.size) localStorage.setItem(markerKey(uid), JSON.stringify([...ids]));
    else localStorage.removeItem(markerKey(uid));
  } catch {
    // Storage blocked: the edits are still sent while this window is open.
  }
}

/** The signed-in account (its marker and local copies). */
export function setUnsyncedOwner(uid: string | null) {
  owner = uid;
}

/** A page's edits became unsynced (true) or the room holds them all (false). */
export function markUnsynced(pageId: string, on: boolean) {
  if (on === pages.has(pageId)) return;
  if (on) pages.add(pageId);
  else pages.delete(pageId);
  if (owner) {
    const marker = readMarker(owner);
    if (on) marker.add(pageId);
    else marker.delete(pageId);
    writeMarker(owner, marker);
  }
  version++;
  for (const l of [...listeners]) l();
}

/** Whether page `pageId` (or any page, without one) has unsynced edits. */
export const hasUnsynced = (pageId?: string | null) => (pageId ? pages.has(pageId) : pages.size > 0);

export function useUnsynced(pageId: string | null): boolean {
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
    () => version,
  );
  return hasUnsynced(pageId);
}

/**
 * The window (or the desktop app) asks before closing while any edit is unsynced: the browser
 * shows its own prompt; Electron emits `will-prevent-unload`, where the app asks (desktop main.js).
 */
export function onBeforeUnload(e: BeforeUnloadEvent) {
  if (pages.size === 0) return;
  e.preventDefault();
  e.returnValue = '';
}
if (typeof window !== 'undefined') window.addEventListener('beforeunload', onBeforeUnload);

/**
 * At start, for account `uid`: local copies of pages not in its marker are deleted (a window
 * closed while everything was synced leaves one); the pages in it are opened in the background
 * (live-rooms.ts, the editor chunk) until the room holds their edits.
 */
export async function startUnsyncedFlush(uid: string, open = () => import('../editor/live-rooms')): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const pending = readMarker(uid);
  const prefix = localCopyName(uid, '');
  try {
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const d of dbs) {
      const id = d.name?.startsWith(prefix) ? d.name.slice(prefix.length) : null;
      if (id && !pending.has(id) && !pages.has(id)) indexedDB.deleteDatabase(d.name!);
    }
  } catch {
    // No list of databases (an old browser): nothing to clean.
  }
  if (pending.size) (await open()).flushStoredRooms([...pending]);
}
