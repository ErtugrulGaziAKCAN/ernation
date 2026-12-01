// @vitest-environment jsdom
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Popover } from '../src/ui/Popover';

// A dialog popover (settings, pickers: P4-R79 I3) keeps Tab inside it, wrapping as a Modal does;
// Escape closes it and focus goes back to the control that opened it.

let root: Root;
let host: HTMLElement;
let anchor: HTMLButtonElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.replaceChildren();
  anchor = document.createElement('button');
  anchor.textContent = 'Aç';
  host = document.createElement('div');
  document.body.append(anchor, host);
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const tab = (shift = false) => {
  const el = document.activeElement as HTMLElement;
  const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e.defaultPrevented;
};

describe('Popover focus trap', () => {
  it('Tab from the last control goes to the first, Shift+Tab from the first to the last; Escape closes and focus returns', () => {
    const onClose = vi.fn();
    anchor.focus();
    const render = (open: boolean) =>
      act(() =>
        root.render(
          open ? (
            <Popover anchor={anchor} onClose={onClose} label="Alanı düzenle">
              <input aria-label="Alan adı" autoFocus />
              <button type="button">Tür</button>
              <button type="button" disabled>
                Kapalı
              </button>
              <button type="button">Alanı sil</button>
            </Popover>
          ) : null,
        ),
      );
    render(true);
    const dialog = document.querySelector('[role="dialog"]')!;
    const [name, , , del] = [...dialog.querySelectorAll<HTMLElement>('input, button')];
    expect(document.activeElement).toBe(name);
    del!.focus();
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(name);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(del);
    // Between the ends the browser moves focus itself.
    name!.focus();
    expect(tab()).toBe(false);

    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).toHaveBeenCalledOnce();
    render(false);
    expect(document.activeElement).toBe(anchor);
  });

  it('skips a control hidden with display:none at either end (N5)', () => {
    act(() =>
      root.render(
        <Popover anchor={anchor} onClose={() => {}} label="Ayarlar">
          <button type="button" style={{ display: 'none' }}>
            Gizli baş
          </button>
          <input aria-label="Ad" autoFocus />
          <button type="button">Son</button>
          <div style={{ display: 'none' }}>
            <button type="button">Gizli son</button>
          </div>
        </Popover>,
      ),
    );
    const dialog = document.querySelector('[role="dialog"]')!;
    const name = dialog.querySelector<HTMLElement>('input')!;
    const last = [...dialog.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent === 'Son')!;
    last.focus();
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(name);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(last);
  });
});

describe('Modal focus trap', () => {
  it('skips a control hidden with display:none (N5)', async () => {
    const { Modal } = await import('../src/ui/Modal');
    act(() =>
      root.render(
        <Modal label="Pencere" onClose={() => {}}>
          <input aria-label="Ad" />
          <button type="button">Tamam</button>
          <button type="button" style={{ display: 'none' }}>
            Gizli
          </button>
        </Modal>,
      ),
    );
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const ok = [...dialog.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent === 'Tamam')!;
    ok.focus();
    expect(tab()).toBe(true);
    // The first control of the window: its close button in the title bar.
    expect(document.activeElement).toBe(dialog.querySelector('.modal-close'));
  });

  it('a focused control out of the tab order (tabindex -1) stays in the cycle (N6)', async () => {
    const { Modal } = await import('../src/ui/Modal');
    act(() =>
      root.render(
        <Modal label="Pencere" onClose={() => {}}>
          <button type="button" tabIndex={0}>
            Bir
          </button>
          <button type="button" tabIndex={-1}>
            İki
          </button>
          <button type="button">Üç</button>
          <button type="button" tabIndex={-1}>
            Dört
          </button>
        </Modal>,
      ),
    );
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const [, two, , four] = [...dialog.querySelectorAll<HTMLElement>('button')].filter((b) => b.textContent);
    // Between controls the browser moves on: the trap does not pull focus back to the first.
    two!.focus();
    expect(tab()).toBe(false);
    // The last one, focused while out of the tab order: Tab wraps to the first control.
    four!.focus();
    expect(tab()).toBe(true);
    expect(document.activeElement).toBe(dialog.querySelector('.modal-close'));
  });

  it('the same in a Popover (N6)', () => {
    act(() =>
      root.render(
        <Popover anchor={anchor} onClose={() => {}} label="Liste">
          <button type="button">Bir</button>
          <button type="button" tabIndex={-1}>
            İki
          </button>
          <button type="button">Üç</button>
        </Popover>,
      ),
    );
    const buttons = [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')];
    buttons[1]!.focus();
    expect(tab()).toBe(false);
    expect(tab(true)).toBe(false);
  });
});

describe('one Escape closes one layer', () => {
  it('a nested popover closed synchronously does not let the outer one see the same Escape, whatever order their listeners run in', () => {
    const outerClose = vi.fn();
    const later = () => outerClose();
    const ui = (inner: boolean, outerKey: number) => (
      // A new onClose identity re-registers the outer listener after the inner one (the order a
      // re-render after a save produces), so the inner listener runs first.
      <Popover anchor={anchor} onClose={outerKey === 0 ? outerClose : later} label="Alanı düzenle">
        <button type="button">Seçenek</button>
        {inner && (
          <Popover
            anchor={anchor}
            onClose={() => {
              // Commit now, as a discrete event can: the inner layer leaves the DOM before the
              // outer listener runs, so the outer is the top layer by then.
              flushSync(() => root.render(ui(false, 1)));
            }}
            label="Seçeneği düzenle"
          >
            <button type="button">Kırmızı</button>
          </Popover>
        )}
      </Popover>
    );
    act(() => root.render(ui(false, 0)));
    act(() => root.render(ui(true, 0)));
    act(() => root.render(ui(true, 1)));
    expect(document.querySelectorAll('[data-layer]').length).toBe(2);
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelectorAll('[data-layer]').length).toBe(1);
    expect(outerClose).not.toHaveBeenCalled();
  });
});
