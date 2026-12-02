import { pendingDbWrites } from '../database/db-store';
import { hasUnsynced } from '../page/unsynced';
import { navigate, pagePath } from '../router';
import { useSyncExternalStore } from 'react';
import type { TabsStore } from './tabs-store';

// The in-app leave guard (F2): a tab action that takes the active tab away from a page whose
// edits the room does not hold yet (offline), or a database cell write the server has not
// answered yet (P4-R38), first asks in the app's own modal (LeaveConfirm).
// Leaving loses nothing while this window stays open (live-rooms.ts keeps the room until it is
// delivered, and the device keeps a copy), so the question is only a warning; staying puts the
// address back if it had already changed (back / forward).

type Request = { resolve(leave: boolean): void };
let request: Request | null = null;
const listeners = new Set<() => void>();
const setRequest = (r: Request | null) => {
  request = r;
  for (const l of [...listeners]) l();
};
/** The open question, for LeaveConfirm. */
export const useLeaveRequest = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => request,
    () => request,
  );

/** Asks once; a second action while it is open is refused. */
export function askLeave(): Promise<boolean> {
  if (request) return Promise.resolve(false);
  return new Promise((resolve) =>
    setRequest({
      resolve(leave) {
        setRequest(null);
        resolve(leave);
      },
    }),
  );
}

type Guard = { pending(pageId: string): boolean; ask(): Promise<boolean>; stayed(pageId: string): void };
/** A page with edits not delivered yet: its body's (the room not connected), or a database cell write in flight (P4-R38). */
export const defaultPending = (id: string) => hasUnsynced(id) || pendingDbWrites(id);
const defaults: Guard = {
  pending: defaultPending,
  ask: askLeave,
  stayed: (id) => navigate(pagePath(id), { replace: true }),
};

/** `store` with its tab actions guarded: the ones that change what the active tab shows ask first. */
export function guardTabs(store: TabsStore, guard: Guard = defaults): TabsStore {
  const shown = () => {
    const s = store.getState();
    return s.tabs.find((t) => t.id === s.activeId)?.pageId ?? null;
  };
  const guarded =
    <A extends unknown[]>(run: (...a: A) => void, leaves: (from: string, ...a: A) => boolean) =>
    (...a: A) => {
      const from = shown();
      if (!from || !leaves(from, ...a) || !guard.pending(from)) return run(...a);
      void guard.ask().then((leave) => {
        if (leave) run(...a);
        else guard.stayed(from);
      });
    };
  return {
    ...store,
    open: guarded(store.open, (from, pageId) => pageId !== from),
    home: guarded(store.home, () => true),
    newTab: guarded(store.newTab, () => true),
    close: guarded(store.close, (_from, tabId) => tabId === store.getState().activeId),
    reopenClosed: guarded(store.reopenClosed, () => store.getState().closed.length > 0),
    activate: guarded(store.activate, (from, tabId) => (store.getState().tabs.find((t) => t.id === tabId)?.pageId ?? null) !== from),
  };
}

// Running import and export jobs (F29): a job registers while it runs, so leaving the window asks
// first. Plan 6 Task 9 owns this registry (and wires `beforeunload` to it); Task 10's import uses
// the same two functions.
let ioJobs = 0;
/** Registers a running import or export job; the returned function ends it (once). */
export function startIoJob(): () => void {
  ioJobs++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    ioJobs--;
  };
}
/** True while an import or export job runs. */
export const ioJobRunning = () => ioJobs > 0;
