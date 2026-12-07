import { useSyncExternalStore } from 'react';

// The on-screen keyboard as CSS variables. Chrome Android resizes the layout viewport itself
// (index.html: interactive-widget=resizes-content); iOS Safari does not, it shrinks only the
// visual viewport. Fixed bottom UI (the keyboard bar, sheets, docked menus) therefore sits at
// `bottom: var(--kb-inset)`, and `--vv-height` is the height still visible.

type Viewport = { height: number; offsetTop: number };

/** The keyboard's height: what the visual viewport leaves of the window below it, never below 0. */
export function kbInset(vv: Viewport | null, innerHeight: number): number {
  if (!vv) return 0;
  return Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop));
}

/** Publishes `--kb-inset` and `--vv-height` on <html> while the visual viewport changes; returns the stop function. */
export function startViewportVars(): () => void {
  const vv = typeof window === 'undefined' ? null : window.visualViewport;
  if (!vv) return () => undefined;
  const root = document.documentElement;
  let frame = 0;
  const write = () => {
    frame = 0;
    root.style.setProperty('--kb-inset', `${kbInset(vv, window.innerHeight)}px`);
    root.style.setProperty('--vv-height', `${Math.round(vv.height)}px`);
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(write);
  };
  write();
  vv.addEventListener('resize', schedule);
  vv.addEventListener('scroll', schedule);
  return () => {
    vv.removeEventListener('resize', schedule);
    vv.removeEventListener('scroll', schedule);
    if (frame) cancelAnimationFrame(frame);
    root.style.removeProperty('--kb-inset');
    root.style.removeProperty('--vv-height');
  };
}

function subscribe(onChange: () => void): () => void {
  const vv = typeof window === 'undefined' ? null : window.visualViewport;
  if (!vv) return () => undefined;
  vv.addEventListener('resize', onChange);
  vv.addEventListener('scroll', onChange);
  return () => {
    vv.removeEventListener('resize', onChange);
    vv.removeEventListener('scroll', onChange);
  };
}

const read = () => (typeof window === 'undefined' ? 0 : kbInset(window.visualViewport, window.innerHeight));

/** The keyboard's height for React (0 without a visualViewport). */
export function useKeyboardInset(): number {
  return useSyncExternalStore(subscribe, read, () => 0);
}
