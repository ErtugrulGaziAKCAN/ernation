// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { navigate } from '../src/router';
import { closeDrawer, openDrawer, useDrawerOpen } from '../src/shell/drawer-store';
import { PhoneDrawer } from '../src/shell/PhoneDrawer';
import { Popover } from '../src/ui/Popover';
import { stubMedia } from './media-stub';

// The off-canvas sidebar (shell/PhoneDrawer.tsx), with the real Sidebar stood in for by a small nav: its rows, a button that opens a
// sheet (the Inbox) and an active page row. What is tested is the drawer's own behaviour: focus, Escape, scrim, route change, inert.

vi.mock('../src/shell/Sidebar', () => ({
  Sidebar: function FakeSidebar(props: { variant?: string }) {
    const [anchor, setAnchor] = useState<HTMLElement | null>(null);
    return (
      <nav data-testid="sidebar" data-variant={props.variant}>
        <button type="button" className="workspace-button">
          Çalışma alanı
        </button>
        <button type="button" className="row page-row active" aria-selected="true">
          Etkin sayfa
        </button>
        <button type="button" id="inbox" onClick={(e) => setAnchor(e.currentTarget)}>
          Gelen Kutusu
        </button>
        {anchor && (
          <Popover anchor={anchor} onClose={() => setAnchor(null)} label="Gelen Kutusu paneli" sheet="full">
            <button type="button">İçerik</button>
          </Popover>
        )}
      </nav>
    );
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let restore: (() => void) | undefined;
let opener: HTMLButtonElement;

function Harness() {
  const open = useDrawerOpen();
  return (
    <>
      <button type="button" data-drawer-opener="" onClick={openDrawer}>
        ☰
      </button>
      <span data-testid="state">{String(open)}</span>
      <PhoneDrawer user={{ id: 'u', role: 'member' } as never} model={{} as never} activePageId="p1" />
    </>
  );
}

beforeEach(() => {
  document.body.replaceChildren();
  restore = stubMedia({ phone: true });
  const body = document.createElement('div');
  body.className = 'app-body';
  const main = document.createElement('main');
  body.append(main);
  host = document.createElement('div');
  document.body.append(body, host);
  navigate('/');
  root = createRoot(host);
  act(() => root.render(<Harness />));
  opener = document.querySelector<HTMLButtonElement>('[data-drawer-opener]')!;
});
afterEach(() => {
  act(() => closeDrawer());
  act(() => root.unmount());
  restore?.();
});

const drawer = () => document.querySelector<HTMLElement>('.drawer')!;
const open = () => act(() => void opener.click());
const escape = () =>
  act(() => void (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));

describe('PhoneDrawer', () => {
  it('open moves focus into the drawer (the active row)', () => {
    open();
    expect(drawer().classList.contains('open')).toBe(true);
    expect(drawer().getAttribute('role')).toBe('dialog');
    expect(drawer().getAttribute('aria-modal')).toBe('true');
    expect(drawer().contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toBe('Etkin sayfa');
    expect(drawer().querySelector('[data-testid="sidebar"]')!.getAttribute('data-variant')).toBe('drawer');
  });

  it('Escape closes it and focus returns to the opener', () => {
    open();
    escape();
    expect(document.querySelector('[data-testid="state"]')!.textContent).toBe('false');
    expect(document.activeElement).toBe(opener);
  });

  it('a scrim tap closes it', () => {
    open();
    act(() => void document.querySelector('.drawer-scrim')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(document.querySelector('[data-testid="state"]')!.textContent).toBe('false');
  });

  it('a route change closes it', async () => {
    open();
    act(() => navigate('/p/00000000-0000-4000-8000-000000000001'));
    // A navigation waits for a pop of the drawer's own history entry still in flight (ui/overlay-history.ts).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(document.querySelector('[data-testid="state"]')!.textContent).toBe('false');
  });

  it('the closed drawer is inert and has no data-layer', () => {
    expect(drawer().hasAttribute('inert')).toBe(true);
    expect(drawer().hasAttribute('data-layer')).toBe(false);
    open();
    expect(drawer().hasAttribute('inert')).toBe(false);
    expect(drawer().hasAttribute('data-layer')).toBe(true);
    act(() => closeDrawer());
    expect(drawer().hasAttribute('inert')).toBe(true);
    expect(drawer().hasAttribute('data-layer')).toBe(false);
  });

  it('main is inert while it is open', () => {
    const main = document.querySelector<HTMLElement>('.app-body > main')!;
    expect(main.hasAttribute('inert')).toBe(false);
    open();
    expect(main.hasAttribute('inert')).toBe(true);
    escape();
    expect(main.hasAttribute('inert')).toBe(false);
  });

  it('Tab wraps inside the open drawer', () => {
    open();
    const controls = [...drawer().querySelectorAll<HTMLElement>('button')];
    controls[controls.length - 1]!.focus();
    const e = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => void document.activeElement!.dispatchEvent(e));
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(controls[0]);
  });

  it('a sheet opened from the drawer (Inbox) closes alone on Escape', () => {
    open();
    act(() => void document.getElementById('inbox')!.click());
    expect(document.querySelector('.sheet-layer')).toBeTruthy();
    escape();
    expect(document.querySelector('.sheet-layer')).toBeNull();
    expect(document.querySelector('[data-testid="state"]')!.textContent).toBe('true');
    escape();
    expect(document.querySelector('[data-testid="state"]')!.textContent).toBe('false');
  });

  it('renders nothing on a desktop width', () => {
    act(() => closeDrawer());
    restore!();
    restore = stubMedia({ phone: false });
    act(() => root.render(<Harness />));
    expect(document.querySelector('.drawer')).toBeNull();
  });
});
