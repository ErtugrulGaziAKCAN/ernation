// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { kbInset, startViewportVars } from '../src/ui/visual-viewport';

// The keyboard's height and the visible height as CSS variables on <html> (iOS Safari ignores
// interactive-widget=resizes-content, so fixed bottom UI sits at --kb-inset from visualViewport).

type Fake = EventTarget & { height: number; offsetTop: number };
function fakeViewport(height: number, offsetTop = 0): Fake {
  return Object.assign(new EventTarget(), { height, offsetTop });
}

const real = Object.getOwnPropertyDescriptor(window, 'visualViewport');
afterEach(() => {
  if (real) Object.defineProperty(window, 'visualViewport', real);
  else delete (window as { visualViewport?: unknown }).visualViewport;
  document.documentElement.removeAttribute('style');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('kbInset', () => {
  it('uses innerHeight − height − offsetTop and never goes below 0', () => {
    expect(kbInset({ height: 544, offsetTop: 0 }, 844)).toBe(300);
    // iOS scrolled the layout under the keyboard: the visible area starts lower, so less is covered.
    expect(kbInset({ height: 544, offsetTop: 100 }, 844)).toBe(200);
    // Pinch zoom or an overscroll can make the sum exceed the window.
    expect(kbInset({ height: 900, offsetTop: 20 }, 844)).toBe(0);
    expect(kbInset({ height: 543.6, offsetTop: 0 }, 844)).toBe(300);
    expect(kbInset(null, 844)).toBe(0);
  });
});

describe('startViewportVars', () => {
  it('writes --kb-inset and --vv-height on a fake visualViewport resize and stops cleanly', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => setTimeout(() => fn(0), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    const vv = fakeViewport(844);
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    const root = document.documentElement;
    const stop = startViewportVars();
    expect(root.style.getPropertyValue('--kb-inset')).toBe('0px');
    expect(root.style.getPropertyValue('--vv-height')).toBe('844px');
    vv.height = 544;
    vv.dispatchEvent(new Event('resize'));
    vv.dispatchEvent(new Event('scroll'));
    vi.runAllTimers();
    expect(root.style.getPropertyValue('--kb-inset')).toBe('300px');
    expect(root.style.getPropertyValue('--vv-height')).toBe('544px');
    stop();
    vv.height = 700;
    vv.dispatchEvent(new Event('resize'));
    vi.runAllTimers();
    // Stopped: nothing is written any more, and the variables are gone.
    expect(root.style.getPropertyValue('--kb-inset')).toBe('');
    expect(root.style.getPropertyValue('--vv-height')).toBe('');
  });

  it('does nothing without a visualViewport', () => {
    Object.defineProperty(window, 'visualViewport', { value: null, configurable: true });
    const stop = startViewportVars();
    expect(document.documentElement.style.getPropertyValue('--kb-inset')).toBe('');
    expect(() => stop()).not.toThrow();
  });
});
