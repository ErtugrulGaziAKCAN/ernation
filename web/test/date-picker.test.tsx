// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The date picker's zone (P5-R75, Task 13 re-review N2): a floating date-time (no zone) is edited as
// written and its zone select shows "no zone", never the reader's zone; picking a zone pins it, and
// picking "no zone" floats a zoned one.

vi.mock('../src/ui/toast', () => ({ toast: () => undefined, Toasts: () => null }));

const { DatePicker } = await import('../src/database/cells/DatePicker');
const { setLocale } = await import('../src/i18n');

let root: Root | null = null;
let host: HTMLElement;
beforeEach(() => {
  setLocale('tr');
  host = document.createElement('div');
  document.body.replaceChildren(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

const zoneSelect = () => document.querySelector<HTMLSelectElement>('[data-testid="db-date-zone"]')!;
function choose(select: HTMLSelectElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
function open(value: unknown, onWrite: (v: unknown) => void, onClose = () => {}) {
  const anchor = document.createElement('button');
  document.body.append(anchor);
  act(() => root!.render(<DatePicker value={value} label="Tarih" anchor={anchor} onWrite={onWrite} onClose={onClose} />));
}
/** Closes the picker as Escape does (it writes on close). */
const unmount = () => act(() => root!.render(null));

describe('DatePicker zone (re-review N2)', () => {
  it('a floating time shows the "no zone" option and its time as written', () => {
    open({ start: '2026-12-03T22:30', end: null, tz: null }, vi.fn());
    const select = zoneSelect();
    expect(select.value).toBe('');
    expect(select.options[0]!.value).toBe('');
    expect(select.options[0]!.textContent).toBe('Dilimsiz (herkese aynı saat)');
    expect(document.querySelector<HTMLInputElement>('input[type="datetime-local"]')!.value).toBe('2026-12-03T22:30');
  });

  it('picking a zone pins a floating time to it; picking "no zone" floats a zoned one', () => {
    const pinned = vi.fn();
    open({ start: '2026-12-03T22:30', end: null, tz: null }, pinned);
    choose(zoneSelect(), 'Asia/Tokyo');
    unmount();
    expect(pinned).toHaveBeenCalledWith({ start: '2026-12-03T22:30', end: null, tz: 'Asia/Tokyo' });

    const floated = vi.fn();
    open({ start: '2026-12-03T22:30', end: null, tz: 'Europe/Istanbul' }, floated);
    expect(zoneSelect().value).toBe('Europe/Istanbul');
    choose(zoneSelect(), '');
    unmount();
    expect(floated).toHaveBeenCalledWith({ start: '2026-12-03T22:30', end: null, tz: null });
  });
});
