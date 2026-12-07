import { useEffect, useRef } from 'react';

// Swipe-to-dismiss for sheets (down) and the drawer (left), on Pointer Events only: no touchmove
// listener, so nothing here can call preventDefault inside a passive listener (Chrome logs that as
// an intervention, and the e2e run fails on any console error). The grab handle has
// `touch-action: none`, the drawer `touch-action: pan-y`, so the browser leaves the gesture to us.

/** True when a drag of `delta` px (positive = towards closing) at `velocity` px/ms ends the sheet. */
export function swipeDecision(s: { delta: number; velocity: number; size: number }): boolean {
  if (s.delta <= 0) return false;
  if (s.delta > Math.min(120, s.size * 0.25)) return true;
  return s.velocity > 0.5 && s.delta > 24;
}

export type SwipeOptions = {
  axis: 'x' | 'y';
  /** 1: closing is towards +axis (down, right); -1: towards -axis (left, up). */
  sign: 1 | -1;
  /** The drag so far, in px towards closing (never negative). */
  onMove(delta: number): void;
  /** The finger left: close, or spring back. */
  onEnd(close: boolean): void;
};

export function useSwipe(el: HTMLElement | null, opts: SwipeOptions): void {
  const latest = useRef(opts);
  latest.current = opts;
  useEffect(() => {
    if (!el) return;
    let start: { id: number; at: number; time: number } | null = null;
    const pos = (e: PointerEvent) => (latest.current.axis === 'x' ? e.clientX : e.clientY);
    const delta = (e: PointerEvent) => Math.max(0, (pos(e) - start!.at) * latest.current.sign);
    const down = (e: PointerEvent) => {
      if (e.pointerType !== 'touch' && e.pointerType !== 'pen') return;
      if (start) return;
      start = { id: e.pointerId, at: pos(e), time: e.timeStamp };
      try {
        el.setPointerCapture?.(e.pointerId);
      } catch {
        // A pointer that is not active any more (a synthetic one): the gesture still works through the events.
      }
    };
    const move = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      latest.current.onMove(delta(e));
    };
    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (!start || e.pointerId !== start.id) return;
      const d = delta(e);
      const elapsed = Math.max(1, e.timeStamp - start.time);
      start = null;
      const size = latest.current.axis === 'x' ? el.offsetWidth : el.offsetHeight;
      latest.current.onEnd(!cancelled && swipeDecision({ delta: d, velocity: d / elapsed, size }));
    };
    const up = (e: PointerEvent) => finish(e, false);
    const cancel = (e: PointerEvent) => finish(e, true);
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', cancel);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
    };
  }, [el]);
}
