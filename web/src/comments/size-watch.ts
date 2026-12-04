import { useCallback, useEffect, useRef } from 'react';

// The heights of drawn items, watched with one ResizeObserver (Plan 6 Task 5, review round 1,
// finding 1): `watch(id)` is the item's ref, the same function for the same id on every render, so
// a re-render never lets an item go and observes it again (a new observation always reports once,
// which with an inline ref asked for a layout every frame). `onChange` runs only when an item's
// height really changed (or a new item reported its first height), once per report.

export function useSizeWatch(onChange: () => void): (id: string) => (el: HTMLElement | null) => void {
  const latest = useRef(onChange);
  latest.current = onChange;
  const observer = useRef<ResizeObserver | null>(null);
  const els = useRef(new Map<string, HTMLElement>());
  const seen = useRef(new WeakMap<Element, number>());
  const refs = useRef(new Map<string, (el: HTMLElement | null) => void>());

  const sizes = () => {
    if (!observer.current && typeof ResizeObserver !== 'undefined') {
      observer.current = new ResizeObserver((entries) => {
        let changed = false;
        for (const e of entries) {
          const h = e.contentRect.height;
          if (seen.current.get(e.target) !== h) {
            seen.current.set(e.target, h);
            changed = true;
          }
        }
        if (changed) latest.current();
      });
    }
    return observer.current;
  };

  useEffect(
    () => () => {
      observer.current?.disconnect();
      observer.current = null;
    },
    [],
  );

  return useCallback((id: string) => {
    let ref = refs.current.get(id);
    if (!ref) {
      ref = (el: HTMLElement | null) => {
        const was = els.current.get(id);
        if (was === el) return;
        if (was) sizes()?.unobserve(was);
        if (el) {
          els.current.set(id, el);
          sizes()?.observe(el);
        } else {
          els.current.delete(id);
          refs.current.delete(id);
        }
      };
      refs.current.set(id, ref);
    }
    return ref;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}
