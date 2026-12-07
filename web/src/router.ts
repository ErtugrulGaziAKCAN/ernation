import { useSyncExternalStore } from 'react';
import { afterSettled, overlayDepth } from './ui/overlay-history';

// A tiny router (no library): history.pushState + popstate.
// Routes: /login, /join (token in the fragment), /signup, / (home), /p/<pageId> (`?v=<view>` a
// database view, `?peek=<row>` a row opened over it, `?thread=<id>` a comment thread selected when the
// page, or the peeked row, opens: Plan 6 Task 5; the Inbox and "Yorum bağlantısını kopyala" link to it).

export type Route =
  | { name: 'login'; error: string | null; next: string }
  | { name: 'join' }
  | { name: 'signup'; error: string | null }
  | { name: 'home' }
  | { name: 'page'; pageId: string; view?: string; peek?: string; thread?: string };

const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};
if (typeof window !== 'undefined') window.addEventListener('popstate', notify);

/**
 * The path the app may send a user to after sign-in, by the server's rule
 * (worker/src/auth/google.ts safeNext): at most 1024 printable ASCII
 * characters, one leading "/" not followed by "/" or "\", no "\" anywhere,
 * and it must stay on this origin. Anything else is "/".
 */
export function safeNext(v: string | null): string {
  if (typeof v !== 'string' || v.length > 1024) return '/';
  if (!/^\/(?![/\\])[\x21-\x5b\x5d-\x7e]*$/.test(v)) return '/';
  const base = 'https://ernation.invalid';
  try {
    return new URL(v, base).origin === base ? v : '/';
  } catch {
    return '/';
  }
}

/**
 * Paths the Worker renders itself (the AI connector's OAuth consent page,
 * Task 17): after sign-in the browser loads them, the app does not route them.
 */
export const isServerPage = (path: string) => /^\/authorize(?:[?#]|$)/.test(path);

export function parseRoute(path: string, search: string): Route {
  if (path === '/login') {
    const q = new URLSearchParams(search);
    return { name: 'login', error: q.get('error'), next: safeNext(q.get('next')) };
  }
  if (path === '/join') return { name: 'join' };
  if (path === '/signup') return { name: 'signup', error: new URLSearchParams(search).get('error') };
  const m = /^\/p\/([^/]+)\/?$/.exec(path);
  if (m) {
    const q = new URLSearchParams(search);
    const view = q.get('v');
    const peek = q.get('peek');
    const thread = q.get('thread');
    return { name: 'page', pageId: decodeURIComponent(m[1]!), ...(view ? { view } : {}), ...(peek ? { peek } : {}), ...(thread ? { thread } : {}) };
  }
  return { name: 'home' };
}

let cachedKey = '';
let cached: Route = { name: 'home' };
function current(): Route {
  const key = location.pathname + location.search;
  if (key !== cachedKey) {
    cachedKey = key;
    cached = parseRoute(location.pathname, location.search);
  }
  return cached;
}

export function navigate(path: string, opts: { replace?: boolean } = {}) {
  if (isServerPage(path)) {
    if (opts.replace) location.replace(path);
    else location.assign(path);
    return;
  }
  if (location.pathname + location.search + location.hash === path) return;
  // The same page without an anchor: the address keeps its anchor (`#b-<block>`, a link to a block).
  if (!path.includes('#') && location.pathname + location.search === path) return;
  // The same page without a query: a page address keeps its view and peek (`?v=`, `?peek=`, Plan 5).
  if (path.startsWith('/p/') && !path.includes('?') && !path.includes('#') && location.pathname === path) return;
  // A phone overlay's history entry (ui/overlay-history.ts) is waiting to pop: go on after it.
  afterSettled(() => {
    // The current entry is one an open overlay pushed (same page, same depth): a new page takes its place,
    // so closing the overlay finds nothing to pop and Back from the page goes where it went before.
    if (opts.replace) history.replaceState(entry(depth(), history.state), '', path);
    else if (overlayDepth() > 0) history.replaceState(entry(depth() + 1, history.state), '', path);
    else history.pushState(entry(depth() + 1, history.state), '', path);
    notify();
  });
}

/** How many of the app's own steps lie behind this history entry (0 on the first page it showed). */
const depth = () => {
  const d = (history.state as { ernDepth?: unknown } | null)?.ernDepth;
  return typeof d === 'number' ? d : 0;
};
/** A history entry of the app: its depth, and what else the app keeps in the state (the stale-reload guard's `ernStaleAt`, room-epoch.ts). */
const entry = (ernDepth: number, old: unknown) => {
  const at = (old as { ernStaleAt?: unknown } | null)?.ernStaleAt;
  return typeof at === 'number' ? { ernDepth, ernStaleAt: at } : { ernDepth };
};

/** ⌘[: the previous address of the app; at the first one it stays (no leaving for the site before). */
export function back() {
  if (depth() > 0) history.back();
}

/** True when the app has an address of its own behind this one (so `back()` goes somewhere). */
export const canGoBack = (): boolean => depth() > 0;

/** ⌘]: the next address, when back went there before (nothing otherwise). */
export function forward() {
  history.forward();
}

export const pagePath = (pageId: string | null) => (pageId ? `/p/${pageId}` : '/');

/** `path` + `search` + `hash` without the query parameter `name`. */
export function withoutParam(path: string, search: string, hash: string, name: string): string {
  const q = new URLSearchParams(search);
  q.delete(name);
  const rest = q.toString();
  return `${path}${rest ? `?${rest}` : ''}${hash}`;
}

/** Drops a query parameter from the address in place (no new history entry), and the route follows (`?thread=` once it was shown). */
export function dropParam(name: string): void {
  if (!new URLSearchParams(location.search).has(name)) return;
  history.replaceState(history.state, '', withoutParam(location.pathname, location.search, location.hash, name));
  notify();
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    current,
    current,
  );
}
