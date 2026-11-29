import { useSyncExternalStore } from 'react';

// Theme choice (parity 2.22: light, dark, system), kept per browser in
// localStorage `ern.theme`. The resolved theme goes on <html data-theme>,
// which theme.css reads.

export type ThemeChoice = 'light' | 'dark' | 'system';
const KEY = 'ern.theme';
const listeners = new Set<() => void>();

function read(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

let choice: ThemeChoice = typeof window === 'undefined' ? 'system' : read();
const media = typeof window === 'undefined' ? null : window.matchMedia('(prefers-color-scheme: dark)');

function apply() {
  const dark = choice === 'dark' || (choice === 'system' && !!media?.matches);
  const root = document.documentElement;
  // Colours switch at once: hover transitions would fade rows through the old theme.
  root.classList.add('theme-switching');
  root.dataset.theme = dark ? 'dark' : 'light';
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
}

export function initTheme() {
  apply();
  media?.addEventListener('change', () => {
    if (choice === 'system') apply();
  });
}

export function setTheme(next: ThemeChoice) {
  choice = next;
  try {
    if (next === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    // not saved; applies to this session
  }
  apply();
  for (const l of listeners) l();
}

export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => choice,
    () => choice,
  );
}
