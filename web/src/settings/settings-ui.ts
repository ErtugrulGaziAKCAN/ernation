import { useSyncExternalStore } from 'react';

// Which settings section is open (null: the window is closed). Opened from
// the sidebar's Ayarlar row and the workspace menu; Shell renders it.

export type SettingsTab = 'account' | 'preferences' | 'connections' | 'workspace' | 'people' | 'teamspaces';

let open: SettingsTab | null = null;
const listeners = new Set<() => void>();

export function openSettings(tab: SettingsTab | null = 'account') {
  open = tab;
  for (const l of listeners) l();
}

export const closeSettings = () => openSettings(null);

export const useSettingsTab = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => open,
    () => open,
  );
