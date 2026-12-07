import { useEffect, useRef } from 'react';
import { isPhone } from './viewport';

// Android / browser Back closes the top overlay on a phone, like a native app (mobile plan, ruling R6 as
// changed: it replaces "overlays add no history entries"). The phone drawer, the bottom sheets
// (ui/Popover.tsx, ui/Modal.tsx) and the full-screen comments and history panels register here while they
// are open; for each one a history entry is pushed (same address, `ernOverlay: n` in its state, n = the
// number of overlay entries up to and including it), so the browser's Back pops that entry and the
// popstate closes the top overlay instead of leaving the page.
//
// The history state alone says how many overlay entries lie behind the current entry (`held`), so nothing
// else tracks them, and a navigation that replaced one (router.ts `navigate`) simply makes `held` 0:
//  - `reconcile` makes `held` equal the number of open overlays: it pushes the missing entries and, when
//    an overlay closed any way other than Back (×, Escape, scrim, swipe, an action), pops the extra ones
//    with one history.go(-k). It runs in a microtask, so a sheet that closes in the same commit another
//    opens costs no history change at all.
//  - A pop the browser made (the Back button, a swipe) closes overlays down to the entry it landed on.
//  - An overlay entry landed on with nothing open for it (a stale entry: a forward step, or a navigation
//    that replaced the entry above it) is skipped by going back past it, so the address is never stuck.
//  - While our own history.go is in flight the router queues navigations (`afterSettled`): a push made
//    before the pop completes would be popped itself.
// Only a phone-wide window registers (isPhone()): at ≥ 768 px no entry is ever added. The page's own
// history handling (router.ts `ernDepth`, the row peek's entry) is untouched: overlay entries copy the
// entry's state, so `ernDepth` is unchanged and `back()` / `canGoBack()` read the same value.

const KEY = 'ernOverlay';

type Overlay = { close: () => void };
const open: Overlay[] = [];
let pending = false;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let scheduled = false;
const after: (() => void)[] = [];

/** How many overlay history entries lie behind (and include) the current entry. */
export function overlayDepth(): number {
  const n = (history.state as Record<string, unknown> | null)?.[KEY];
  return typeof n === 'number' && n > 0 ? n : 0;
}

/** Runs `fn` once no overlay pop is in flight (at once when none is). Router navigations use it. */
export function afterSettled(fn: () => void): void {
  if (pending) after.push(fn);
  else fn();
}

function settle() {
  pending = false;
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = null;
  for (const fn of after.splice(0)) fn();
}

function reconcile() {
  scheduled = false;
  if (pending || typeof history === 'undefined') return;
  const held = overlayDepth();
  const want = open.length;
  if (held < want) {
    for (let n = held + 1; n <= want; n++) history.pushState({ ...((history.state as object | null) ?? {}), [KEY]: n }, '');
  } else if (held > want) {
    pending = true;
    // A pop that never reports (nothing to go back to) must not hold navigation for ever.
    pendingTimer = setTimeout(() => {
      settle();
      schedule();
    }, 1000);
    history.go(-(held - want));
  }
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(reconcile);
}

function onPopState() {
  const landed = overlayDepth();
  if (pending) {
    settle();
  } else {
    // The browser went back (or forward) by itself: the overlays whose entries are gone close.
    while (open.length > landed) open.pop()!.close();
  }
  schedule();
}
if (typeof window !== 'undefined') window.addEventListener('popstate', onPopState);

/** Registers an open overlay: its history entry exists until the returned function is called (or Back closes it). */
export function registerOverlay(close: () => void): () => void {
  if (!isPhone()) return () => {};
  const overlay: Overlay = { close };
  open.push(overlay);
  schedule();
  return () => {
    const i = open.indexOf(overlay);
    if (i >= 0) open.splice(i, 1);
    schedule();
  };
}

/** While `active`, the component is a phone overlay: Back calls `onClose`. */
export function useOverlayHistory(active: boolean, onClose: () => void): void {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!active) return;
    return registerOverlay(() => close.current());
  }, [active]);
}
