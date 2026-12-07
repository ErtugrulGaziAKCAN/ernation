import { useSyncExternalStore } from 'react';

// The one source of truth for "is this a phone": layout swaps (drawer, sheets, compact header) key on
// width, touch affordances on the pointer. CSS cannot read these constants inside @media, so every
// phone rule is written with the literal query; web/test/phone-breakpoint.test.ts keeps them equal.

export const PHONE_MAX_PX = 767;
/** Layout: drawer, header, sheets. */
export const PHONE_QUERY = '(max-width: 767px)';
/** Affordances: reveal hover-only controls. Independent of width. */
export const TOUCH_QUERY = '(hover: none) and (pointer: coarse)';

/** False without matchMedia (jsdom, server rendering). */
export function matches(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

function subscribe(query: string, onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined;
  const list = window.matchMedia(query);
  list.addEventListener('change', onChange);
  return () => list.removeEventListener('change', onChange);
}

export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => subscribe(query, onChange),
    () => matches(query),
    () => false,
  );
}

export const useIsPhone = () => useMedia(PHONE_QUERY);
export const useIsTouch = () => useMedia(TOUCH_QUERY);
/** For code outside React (placement, peek mode). */
export const isPhone = () => matches(PHONE_QUERY);
