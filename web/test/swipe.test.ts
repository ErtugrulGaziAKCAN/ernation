// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { swipeDecision, useSwipe } from '../src/ui/swipe';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('swipeDecision', () => {
  it('a short slow drag does not close', () => {
    expect(swipeDecision({ delta: 40, velocity: 0.05, size: 400 })).toBe(false);
  });
  it('a quarter-height drag closes', () => {
    expect(swipeDecision({ delta: 101, velocity: 0.05, size: 400 })).toBe(true);
    // The cap: never more than 120 px, however tall the sheet is.
    expect(swipeDecision({ delta: 121, velocity: 0.05, size: 2000 })).toBe(true);
    expect(swipeDecision({ delta: 119, velocity: 0.05, size: 2000 })).toBe(false);
  });
  it('a fast flick of 30 px closes', () => {
    expect(swipeDecision({ delta: 30, velocity: 0.8, size: 400 })).toBe(true);
    expect(swipeDecision({ delta: 20, velocity: 0.8, size: 400 })).toBe(false);
  });
  it('a drag the other way never closes', () => {
    expect(swipeDecision({ delta: -200, velocity: -2, size: 400 })).toBe(false);
  });
});

function pointer(type: string, init: { x?: number; y?: number; pointerType?: string }) {
  const e = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.x ?? 0,
    clientY: init.y ?? 0,
  });
  Object.assign(e, { pointerId: 1, pointerType: init.pointerType ?? 'touch' });
  return e;
}

describe('useSwipe', () => {
  function mount(opts: { axis: 'x' | 'y'; sign: 1 | -1 }) {
    const el = document.createElement('div');
    Object.defineProperty(el, 'offsetHeight', { value: 400 });
    Object.defineProperty(el, 'offsetWidth', { value: 400 });
    document.body.append(el);
    const onMove = vi.fn();
    const onEnd = vi.fn();
    const add = vi.spyOn(el, 'addEventListener');
    const host = document.createElement('div');
    const root = createRoot(host);
    function Probe() {
      useSwipe(el, { ...opts, onMove, onEnd });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    return { el, onMove, onEnd, add, unmount: () => act(() => root.unmount()) };
  }

  it('the hook registers no touchmove listener', () => {
    const { add, unmount } = mount({ axis: 'y', sign: 1 });
    const types = add.mock.calls.map((c) => c[0]);
    expect(types).toContain('pointerdown');
    expect(types).not.toContain('touchmove');
    expect(types).not.toContain('touchstart');
    unmount();
  });

  it('a downward touch drag past the threshold ends with close = true', () => {
    const { el, onMove, onEnd, unmount } = mount({ axis: 'y', sign: 1 });
    act(() => void el.dispatchEvent(pointer('pointerdown', { y: 100 })));
    act(() => void el.dispatchEvent(pointer('pointermove', { y: 150 })));
    expect(onMove).toHaveBeenLastCalledWith(50);
    act(() => void el.dispatchEvent(pointer('pointermove', { y: 250 })));
    act(() => void el.dispatchEvent(pointer('pointerup', { y: 250 })));
    expect(onEnd).toHaveBeenCalledWith(true);
    unmount();
  });

  it('a left drag closes a drawer (axis x, sign -1) and a mouse drag does nothing', () => {
    const { el, onEnd, onMove, unmount } = mount({ axis: 'x', sign: -1 });
    act(() => void el.dispatchEvent(pointer('pointerdown', { x: 300, pointerType: 'mouse' })));
    act(() => void el.dispatchEvent(pointer('pointermove', { x: 100, pointerType: 'mouse' })));
    expect(onMove).not.toHaveBeenCalled();
    act(() => void el.dispatchEvent(pointer('pointerdown', { x: 300 })));
    act(() => void el.dispatchEvent(pointer('pointermove', { x: 150 })));
    act(() => void el.dispatchEvent(pointer('pointerup', { x: 150 })));
    expect(onEnd).toHaveBeenCalledWith(true);
    unmount();
  });

  it('a cancelled pointer ends without closing', () => {
    const { el, onEnd, unmount } = mount({ axis: 'y', sign: 1 });
    act(() => void el.dispatchEvent(pointer('pointerdown', { y: 0 })));
    act(() => void el.dispatchEvent(pointer('pointermove', { y: 300 })));
    act(() => void el.dispatchEvent(pointer('pointercancel', { y: 300 })));
    expect(onEnd).toHaveBeenCalledWith(false);
    unmount();
  });
});
