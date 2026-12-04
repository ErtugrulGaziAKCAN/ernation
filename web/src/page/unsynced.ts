import { EDITOR_SCHEMA_VERSION } from '@ernation/shared';
import { useSyncExternalStore } from 'react';

// Pages with edits the room does not hold yet (F2), for the shell. live-rooms.ts sets them:
// - `pending`: edits sent or waiting that the room has not confirmed. Kept in localStorage per
//   account, so the next start sends what a closed window kept on this device
//   (`startUnsyncedFlush`), which also deletes copies nobody needs;
// - `atRisk`: pending while the room is not connected (offline, reconnecting). Only these make the
//   leave guard and the window ask (`beforeunload`; the desktop app shows its own dialog): while
//   connected, an edit is on its way and the room stays open in the background until it lands,
//   so leaving right after typing needs no question.
// No Yjs here: the shell stays out of the editor chunk.

const pages = new Set<string>();
const marked = new Set<string>();
const listeners = new Set<() => void>();
let owner: string | null = null;
let version = 0;

const markerKey = (uid: string) => `ern.unsynced.${uid}`;
/**
 * The IndexedDB database of a page's local copy (live-rooms.ts), per account and per editor schema
 * version (P6-R79 A): an older editor deletes the nodes and marks it does not know from any copy it
 * opens, so a newer one never shares a copy with it. The name never starts with `ern-page-`, which
 * Plan 5's bundle cleans up as its own at start.
 */
export const localCopyName = (uid: string, pageId: string) => `ern-v${EDITOR_SCHEMA_VERSION}-page-${uid}-${pageId}`;
/** The names older editors gave the same copy: main's unversioned one (version 1), then `ern-v<N>-page-…` below the current version. */
export const legacyCopyNames = (uid: string, pageId: string): string[] => [
  `ern-page-${uid}-${pageId}`,
  ...Array.from({ length: Math.max(EDITOR_SCHEMA_VERSION - 2, 0) }, (_, i) => `ern-v${i + 2}-page-${uid}-${pageId}`),
];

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

const recoveryKey = (uid: string) => `ern.legacy.${uid}`;

function readRecovery(uid: string): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(recoveryKey(uid)) ?? '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

function writeRecovery(uid: string, copies: Record<string, string>) {
  try {
    if (Object.keys(copies).length) localStorage.setItem(recoveryKey(uid), JSON.stringify(copies));
    else localStorage.removeItem(recoveryKey(uid));
  } catch {
    // Storage blocked: the notice shows again at the next look.
  }
}

/**
 * Device copies an older editor wrote that hold edits never sent (P6-R80): they are never merged into
 * a room (an older editor's deletions of content it could not show would break the blocks a newer
 * editor builds), only kept read-only under their old name for the person to re-apply by hand. Per
 * account, page → copy name; the page shows a notice that opens the copy (editor/LegacyCopyView.tsx).
 */
export function keepForRecovery(uid: string, pageId: string, name: string) {
  const copies = readRecovery(uid);
  if (copies[pageId] === name) return;
  copies[pageId] = name;
  writeRecovery(uid, copies);
  notify();
}

/** The old copy of page `pageId` kept for recovery for the signed-in account, or null. */
export const recoveryCopyOf = (pageId: string): string | null => (owner ? (readRecovery(owner)[pageId] ?? null) : null);

/**
 * The old copy of `pageId` is gone ("Sil"): it leaves the list, and the page's unsynced mark goes too,
 * unless this tab's own room still has edits of that page to deliver.
 */
export function forgetRecovery(pageId: string) {
  if (!owner) return;
  const copies = readRecovery(owner);
  delete copies[pageId];
  writeRecovery(owner, copies);
  if (!marked.has(pageId)) {
    const marker = readMarker(owner);
    if (marker.delete(pageId)) writeMarker(owner, marker);
  }
  notify();
}

/** The old copy of `pageId` kept for recovery, followed (the page's notice). */
export function useRecoveryCopy(pageId: string): string | null {
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
    () => version,
  );
  return recoveryCopyOf(pageId);
}

function notify() {
  version++;
  for (const l of [...listeners]) l();
}

/**
 * Whether account `uid`'s marker names page `pageId`: a window closed before the room confirmed
 * that page's edits, so its local copy may hold some (live-rooms.ts takes the mark over).
 */
export const storedUnsynced = (uid: string, pageId: string) => readMarker(uid).has(pageId);

/** The signed-in account (its marker and local copies). */
export function setUnsyncedOwner(uid: string | null) {
  owner = uid;
}

/** A page's edits: `pending` the room has not confirmed them, `atRisk` and it is not connected either. */
export function markUnsynced(pageId: string, state: { pending: boolean; atRisk: boolean }) {
  if (state.pending !== marked.has(pageId)) {
    if (state.pending) marked.add(pageId);
    else marked.delete(pageId);
    if (owner) {
      const marker = readMarker(owner);
      if (state.pending) marker.add(pageId);
      else marker.delete(pageId);
      writeMarker(owner, marker);
    }
  }
  const risk = state.pending && state.atRisk;
  if (risk === pages.has(pageId)) return;
  if (risk) pages.add(pageId);
  else pages.delete(pageId);
  version++;
  for (const l of [...listeners]) l();
}

/**
 * The window goes away (closed, reloaded): the pages this tab still holds marks for are written to
 * the marker again. The mark is one per page for every tab of the browser, and another tab done with
 * the same page (its room confirmed and read the shared copy again) may have cleared it after this
 * tab marked it; this tab's later edits in that copy would then be deleted unsent at the next start.
 */
export function onPageHide() {
  if (!owner || marked.size === 0) return;
  const marker = readMarker(owner);
  const before = marker.size;
  for (const id of marked) marker.add(id);
  if (marker.size !== before) writeMarker(owner, marker);
}
if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

/** Whether page `pageId` (or any page, without one) has unsynced edits while its room is not connected. */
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
 * Other unsynced work the window close asks about: database cell writes in flight (P4-R38), and a
 * running import or export job (shell/leave-guard.ts `ioJobRunning`, F29).
 */
const unloadChecks = new Set<() => boolean>();
export function addUnloadCheck(check: () => boolean): () => void {
  unloadChecks.add(check);
  return () => unloadChecks.delete(check);
}

/** A reload the app does itself because a document went stale (the edits are gone): the guard stays silent (P8-R84 F3). */
let reloading = false;
export const allowReload = (on = true) => void (reloading = on);

/**
 * The window (or the desktop app) asks before closing while any edit is unsynced or an import or
 * export job runs (`unloadChecks`): the browser
 * shows its own prompt; Electron emits `will-prevent-unload`, where the app asks (desktop main.js).
 * A desktop shell that does not say it shows that dialog (`leaveGuard`, older builds) would only
 * cancel the close silently, so there the window closes: the edits stay in the device copy and
 * the next start sends them (N1).
 */
export function onBeforeUnload(e: BeforeUnloadEvent) {
  if (reloading) return;
  if (pages.size === 0 && ![...unloadChecks].some((check) => check())) return;
  const desktop = typeof window === 'undefined' ? undefined : window.ernationDesktop;
  if (desktop && desktop.leaveGuard !== true) return;
  e.preventDefault();
  e.returnValue = '';
}
if (typeof window !== 'undefined') window.addEventListener('beforeunload', onBeforeUnload);

/**
 * Runs `fn` only while no tab of this browser uses the local copy `name` (an open room holds a
 * shared Web Lock of that name, live-rooms.ts); false when one does, or without Web Locks.
 */
export async function whileUnused(name: string, fn: () => void | Promise<void>): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.locks) return false;
  return navigator.locks.request(name, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await fn();
    return true;
  });
}

/** Deletes an IndexedDB database; resolves when done (or refused). */
export function deleteCopy(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

/**
 * At start, for account `uid`: local copies no tab uses and not in its marker are deleted (a
 * window closed while everything was synced leaves one); the marked ones no tab has open are
 * opened in the background (live-rooms.ts, the editor chunk) until the room holds their edits.
 * Another tab's open copy is never touched. Copies an older editor named (`legacyCopyNames`) are
 * never sent (P6-R80): one of a marked page is kept for recovery (`keepForRecovery`), one already
 * kept stays, any other is deleted.
 */
export async function startUnsyncedFlush(uid: string, open = () => import('../editor/live-rooms')): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const pending = readMarker(uid);
  const current = localCopyName(uid, '');
  const legacy = legacyCopyNames(uid, '');
  const kept = readRecovery(uid);
  const flush: string[] = [];
  try {
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const d of dbs) {
      const name = d.name ?? '';
      if (name.startsWith(current)) {
        const id = name.slice(current.length);
        if (!id || marked.has(id)) continue;
        if (pending.has(id)) await whileUnused(name, () => void flush.push(id));
        else await whileUnused(name, () => deleteCopy(name));
        continue;
      }
      const prefix = legacy.find((p) => name.startsWith(p));
      const id = prefix ? name.slice(prefix.length) : null;
      if (!id || kept[id] === name) continue;
      if (pending.has(id)) keepForRecovery(uid, id, name);
      else await whileUnused(name, () => deleteCopy(name));
    }
  } catch {
    // No list of databases (an old browser): nothing to clean or send.
  }
  if (flush.length) await (await open()).flushStoredRooms(uid, flush);
}
