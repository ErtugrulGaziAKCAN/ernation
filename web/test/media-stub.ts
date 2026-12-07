// A matchMedia for jsdom tests: `phone` and `touch` decide what the shared queries (ui/viewport.ts)
// answer; `set` flips them and fires the queries' change events. Returns the restore function.

import { PHONE_QUERY, TOUCH_QUERY } from '../src/ui/viewport';

type Listener = (e: MediaQueryListEvent) => void;

export function stubMedia(initial: { phone?: boolean; touch?: boolean } = {}): (() => void) & { set(next: { phone?: boolean; touch?: boolean }): void } {
  const state = { phone: !!initial.phone, touch: !!initial.touch };
  const lists = new Set<{
    query: string;
    listeners: Set<Listener>;
    mql: MediaQueryList;
  }>();
  const answer = (query: string) => (query === PHONE_QUERY ? state.phone : query === TOUCH_QUERY ? state.touch : false);
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => {
    const listeners = new Set<Listener>();
    const mql = {
      get matches() {
        return answer(query);
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, l: Listener) => listeners.add(l),
      removeEventListener: (_: string, l: Listener) => listeners.delete(l),
      addListener: (l: Listener) => listeners.add(l),
      removeListener: (l: Listener) => listeners.delete(l),
      dispatchEvent: () => false,
    } as unknown as MediaQueryList;
    lists.add({ query, listeners, mql });
    return mql;
  }) as typeof window.matchMedia;
  const restore = () => {
    window.matchMedia = original;
  };
  restore.set = (next: { phone?: boolean; touch?: boolean }) => {
    if (next.phone !== undefined) state.phone = next.phone;
    if (next.touch !== undefined) state.touch = next.touch;
    for (const l of lists) for (const fn of l.listeners) fn({ matches: answer(l.query), media: l.query } as MediaQueryListEvent);
  };
  return restore;
}
