import { useSyncExternalStore } from 'react';

// Whether the phone's off-canvas sidebar is open: module state read through useSyncExternalStore (as page-state.ts).
// Opened by the header's ☰ (and ⌘\ on a phone-sized window), closed by PhoneDrawer itself.

let open = false;
const listeners = new Set<() => void>();
const set = (next: boolean) => {
  if (open === next) return;
  open = next;
  for (const l of listeners) l();
};

export const openDrawer = (): void => set(true);
export const closeDrawer = (): void => set(false);
export const toggleDrawer = (): void => set(!open);
export const drawerOpen = (): boolean => open;

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export const useDrawerOpen = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => open,
    () => false,
  );
