import { useSyncExternalStore } from 'react';

// Theme choice (parity 2.22: light, dark, system; account-wide). The account's
// choice is users.prefs.theme on the server (Ayarlar > Tercihler); the copy in
// localStorage `ern.theme` paints the first frame before /auth/me answers
// (no flash). The resolved theme goes on <html data-theme>, which theme.css reads.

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
/** The theme on screen now (the choice, or the system's for `system`). */
let resolved: 'light' | 'dark' = 'light';
const resolvedListeners = new Set<() => void>();
const media = typeof window === 'undefined' ? null : window.matchMedia('(prefers-color-scheme: dark)');

function apply() {
  const dark = choice === 'dark' || (choice === 'system' && !!media?.matches);
  const root = document.documentElement;
  const next = dark ? 'dark' : 'light';
  if (next !== resolved) {
    resolved = next;
    for (const l of resolvedListeners) l();
  }
  // Colours switch at once: hover transitions would fade rows through the old theme.
  root.classList.add('theme-switching');
  root.dataset.theme = dark ? 'dark' : 'light';
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
  applyThemeColor();
}

/** The browser's status bar / installed-app title bar follows the page background (<meta name="theme-color">). */
export function applyThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  if (meta && bg) meta.setAttribute('content', bg);
}

export function initTheme() {
  apply();
  media?.addEventListener('change', () => {
    if (choice === 'system') apply();
  });
}

export const isThemeChoice = (v: unknown): v is ThemeChoice => v === 'light' || v === 'dark' || v === 'system';

/** Apply a choice and keep its local copy (saving it to the account is the caller's part). */
export function setTheme(next: ThemeChoice) {
  if (next === choice && document.documentElement.dataset.theme) return;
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

/** The theme on screen now ('light' or 'dark'). */
export const resolvedTheme = (): 'light' | 'dark' => resolved;

/** The theme on screen ('light' or 'dark'), for components that theme themselves (the editor's menus). */
export function useResolvedTheme(): 'light' | 'dark' {
  return useSyncExternalStore(
    (l) => {
      resolvedListeners.add(l);
      return () => resolvedListeners.delete(l);
    },
    () => resolved,
    () => resolved,
  );
}
