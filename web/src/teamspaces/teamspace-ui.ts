import { useSyncExternalStore } from 'react';

// Which teamspace window is open (one at a time, like Notion): browsing,
// creating, or the settings of one teamspace. Shell renders it.

export type TeamspaceView = { kind: 'browse' } | { kind: 'create' } | { kind: 'settings'; id: string } | null;

let view: TeamspaceView = null;
const listeners = new Set<() => void>();

export function openTeamspaceView(next: TeamspaceView) {
  view = next;
  for (const l of listeners) l();
}

export const useTeamspaceView = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => view,
    () => view,
  );
