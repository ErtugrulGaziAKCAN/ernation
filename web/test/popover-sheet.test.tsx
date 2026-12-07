// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MenuItem, Popover } from '../src/ui/Popover';
import { stubMedia } from './media-stub';

// On a phone a Popover is a bottom sheet (ui/sheet.css): the same content, focus rules and layer
// stacking, in a layer that holds a backdrop and the panel. Desktop keeps the anchored popover.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let anchor: HTMLButtonElement;
let restore: (() => void) | undefined;
beforeEach(() => {
  document.body.replaceChildren();
  anchor = document.createElement('button');
  anchor.textContent = 'Aç';
  host = document.createElement('div');
  document.body.append(anchor, host);
  root = createRoot(host);
  vi.useFakeTimers();
});
afterEach(() => {
  act(() => root.unmount());
  restore?.();
  restore = undefined;
  vi.useRealTimers();
});
const tick = () => act(() => void vi.advanceTimersByTime(5));
const down = (el: Element) => act(() => void el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true })));
const key = (k: string, target: Element = document.activeElement ?? document.body) =>
  act(
    () =>
      void target.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: k,
          bubbles: true,
          cancelable: true,
        }),
      ),
  );

describe('Popover as a sheet', () => {
  it('on a phone a Popover renders as a sheet with its label as title', () => {
    restore = stubMedia({ phone: true });
    act(() =>
      root.render(
        <Popover anchor={anchor} onClose={() => {}} label="Çalışma alanı">
          <button type="button">İçerik</button>
        </Popover>,
      ),
    );
    const layer = document.querySelector('.sheet-layer')!;
    expect(layer).toBeTruthy();
    expect(layer.hasAttribute('data-layer')).toBe(true);
    expect(layer.querySelector('.sheet-backdrop')).toBeTruthy();
    const panel = layer.querySelector('.popover.sheet')!;
    expect(panel).toBeTruthy();
    expect(panel.querySelector('.sheet-head .sheet-title')!.textContent).toBe('Çalışma alanı');
    expect(panel.querySelector('.sheet-head .sheet-close')).toBeTruthy();
    expect(layer.querySelector('[role="dialog"][aria-label="Çalışma alanı"]')!.textContent).toContain('İçerik');
  });

  it('sheet="full" adds the full class', () => {
    restore = stubMedia({ phone: true });
    act(() =>
      root.render(
        <Popover anchor={anchor} onClose={() => {}} label="Gelen kutusu" sheet="full">
          <span>x</span>
        </Popover>,
      ),
    );
    expect(document.querySelector('.popover.sheet.full')).toBeTruthy();
  });

  it('a backdrop tap closes only the top sheet when one sheet opened another', () => {
    restore = stubMedia({ phone: true });
    const closeA = vi.fn();
    const closeB = vi.fn();
    function Both() {
      const [b, setB] = useState(false);
      return (
        <Popover anchor={anchor} onClose={closeA} label="A">
          <button type="button" id="open-b" onClick={() => setB(true)}>
            a
          </button>
          {b && (
            <Popover anchor={anchor} onClose={() => (closeB(), setB(false))} label="B">
              <button type="button">b</button>
            </Popover>
          )}
        </Popover>
      );
    }
    act(() => root.render(<Both />));
    tick();
    // B opens from A, as a menu opened from a sheet does: a later layer.
    act(() => void (document.getElementById('open-b') as HTMLElement).click());
    tick();
    const layers = document.querySelectorAll('.sheet-layer');
    expect(layers.length).toBe(2);
    down(layers[1]!.querySelector('.sheet-backdrop')!);
    expect(closeB).toHaveBeenCalledOnce();
    expect(closeA).not.toHaveBeenCalled();
    // A is the top sheet now: its own backdrop closes it.
    down(document.querySelector('.sheet-layer .sheet-backdrop')!);
    expect(closeA).toHaveBeenCalledOnce();
  });

  it('the close button closes it', () => {
    restore = stubMedia({ phone: true });
    const onClose = vi.fn();
    act(() =>
      root.render(
        <Popover anchor={anchor} onClose={onClose} label="X">
          <span>x</span>
        </Popover>,
      ),
    );
    act(() => void (document.querySelector('.sheet-close') as HTMLElement).click());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('menu arrow keys and Escape work in a sheet and focus returns to the anchor', () => {
    restore = stubMedia({ phone: true });
    const onClose = vi.fn();
    anchor.focus();
    const render = (open: boolean) =>
      act(() =>
        root.render(
          open ? (
            <Popover anchor={anchor} onClose={onClose} role="menu" label="Menü">
              <MenuItem label="Bir" onSelect={() => {}} />
              <MenuItem label="İki" onSelect={() => {}} />
            </Popover>
          ) : null,
        ),
      );
    render(true);
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(document.querySelector('.sheet-layer [role="menu"]')).toBeTruthy();
    expect(document.activeElement).toBe(items[0]);
    key('ArrowDown');
    expect(document.activeElement).toBe(items[1]);
    key('ArrowDown');
    expect(document.activeElement).toBe(items[0]);
    key('Escape');
    expect(onClose).toHaveBeenCalledOnce();
    render(false);
    expect(document.activeElement).toBe(anchor);
  });

  it('sheet="none" keeps the anchored popover', () => {
    restore = stubMedia({ phone: true });
    act(() =>
      root.render(
        <Popover anchor={anchor} onClose={() => {}} label="Kişiler" sheet="none">
          <span>x</span>
        </Popover>,
      ),
    );
    expect(document.querySelector('.sheet-layer')).toBeNull();
    expect(document.querySelector('.popover:not(.sheet)')).toBeTruthy();
  });

  it('at desktop width nothing changes (no .sheet class)', () => {
    restore = stubMedia({ phone: false });
    act(() =>
      root.render(
        <Popover anchor={anchor} onClose={() => {}} label="Masaüstü">
          <span>x</span>
        </Popover>,
      ),
    );
    expect(document.querySelector('.sheet, .sheet-layer, .sheet-head')).toBeNull();
    expect(document.querySelector('.popover[role="dialog"]')).toBeTruthy();
  });
});
