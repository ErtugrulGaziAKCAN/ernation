import { useSyncExternalStore } from 'react';

// A tiny router (no library): history.pushState + popstate.
// Routes: /login, /join (token in the fragment), / (home), /p/<pageId>.

export type Route =
  | { name: 'login'; error: string | null; next: string }
  | { name: 'join' }
  | { name: 'home' }
  | { name: 'page'; pageId: string };

const listeners = new Set<() => void>();
const notify = () => {
  for (const l of listeners) l();
};
if (typeof window !== 'undefined') window.addEventListener('popstate', notify);

/** The path the app may send a user to after sign-in: same origin only. */
export function safeNext(v: string | null): string {
  if (!v || !/^\/(?![/\\])/.test(v) || v.includes('\\')) return '/';
  return v;
}

export function parseRoute(path: string, search: string): Route {
  if (path === '/login') {
    const q = new URLSearchParams(search);
    return { name: 'login', error: q.get('error'), next: safeNext(q.get('next')) };
  }
  if (path === '/join') return { name: 'join' };
  const m = /^\/p\/([^/]+)\/?$/.exec(path);
  if (m) return { name: 'page', pageId: decodeURIComponent(m[1]!) };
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
  if (location.pathname + location.search + location.hash === path) return;
  if (opts.replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
  notify();
}

export const pagePath = (pageId: string | null) => (pageId ? `/p/${pageId}` : '/');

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
