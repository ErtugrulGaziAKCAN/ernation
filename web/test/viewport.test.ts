// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isPhone, matches, PHONE_QUERY, useIsPhone } from '../src/ui/viewport';
import { stubMedia } from './media-stub';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let restore: ReturnType<typeof stubMedia> | undefined;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restore?.();
  restore = undefined;
});

function Probe() {
  return createElement('span', { 'data-phone': String(useIsPhone()) });
}

describe('viewport', () => {
  it('useIsPhone follows a matchMedia change event', () => {
    restore = stubMedia({ phone: false });
    act(() => root.render(createElement(Probe)));
    expect(host.querySelector('span')!.dataset.phone).toBe('false');
    act(() => restore!.set({ phone: true }));
    expect(host.querySelector('span')!.dataset.phone).toBe('true');
    act(() => restore!.set({ phone: false }));
    expect(host.querySelector('span')!.dataset.phone).toBe('false');
  });

  it('matches() is false without matchMedia', () => {
    const original = window.matchMedia;
    // @ts-expect-error jsdom has none; make sure of it
    delete window.matchMedia;
    try {
      expect(matches(PHONE_QUERY)).toBe(false);
      expect(isPhone()).toBe(false);
    } finally {
      window.matchMedia = original;
    }
  });

  it('isPhone and useIsPhone read the same query', () => {
    restore = stubMedia({ phone: true });
    act(() => root.render(createElement(Probe)));
    expect(isPhone()).toBe(true);
    expect(host.querySelector('span')!.dataset.phone).toBe('true');
    restore.set({ phone: false });
    expect(isPhone()).toBe(false);
  });
});
