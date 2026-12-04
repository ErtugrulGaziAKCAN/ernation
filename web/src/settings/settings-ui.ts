import { useSyncExternalStore } from 'react';

// Which settings section is open (null: the window is closed). Opened from
// the sidebar's Ayarlar row and the workspace menu; Shell renders it. The row
// with a pending-requests badge opens Kişiler on its Katılma istekleri tab:
// `people` names the Kişiler tab asked for (a new object per request).

export type SettingsTab = 'account' | 'preferences' | 'connections' | 'workspace' | 'people' | 'teamspaces' | 'import' | 'backups';

export type PeopleTab = 'members' | 'guests' | 'invites' | 'requests';

let open: SettingsTab | null = null;
let people: { tab: PeopleTab } | null = null;
const listeners = new Set<() => void>();

export function openSettings(tab: SettingsTab | null = 'account', peopleTab: PeopleTab | null = null) {
  open = tab;
  people = tab === 'people' && peopleTab ? { tab: peopleTab } : null;
  for (const l of listeners) l();
}

export const closeSettings = () => openSettings(null);

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useSettingsTab = () => useSyncExternalStore(subscribe, () => open, () => open);

/** The Kişiler tab the last openSettings asked for, or null (a plain open). */
export const usePeopleTabRequest = () => useSyncExternalStore(subscribe, () => people, () => people);
export const peopleTabRequest = () => people;
