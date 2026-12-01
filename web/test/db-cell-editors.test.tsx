// @vitest-environment jsdom
import './jsdom-editor-env';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PropertyDef } from '@ernation/shared';

// The database cell editors (Task 10 fix round 1, P4-R77):
// - I3: a rich-text cell edits multi-line text in a textarea; opening and leaving it writes nothing,
//   so line breaks, formatting and mentions stay; only a typed change writes.
// - M5: a field being typed in counts as a draft and is saved when it goes away with the page.
// - I1: a list picker applies each change to the cell's current value, not a copy from its opening.
// - M6: the grid's arrows move between the cells' controls.

vi.mock('../src/ui/toast', () => ({ toast: () => undefined, Toasts: () => null }));

const { TextCell } = await import('../src/database/cells/TextCell');
const { SelectCell } = await import('../src/database/cells/SelectCell');
const { DraftContext } = await import('../src/database/db-store');
const { gridMove } = await import('../src/database/Table');

let root: Root | null = null;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.replaceChildren(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

const render = (node: ReactNode) => act(() => root!.render(node));
const type = (el: HTMLTextAreaElement | HTMLInputElement, text: string) =>
  act(() => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
const click = (el: Element) => act(() => (el as HTMLElement).click());

const RICH: PropertyDef = { id: 'not', name: 'Not', type: 'rich_text', config: {} };
/** Two lines, a bold word and a mention: more than a plain field can show. */
const VALUE = [
  { type: 'text', text: 'Birinci satır\nikinci ', styles: {} },
  { type: 'text', text: 'kalın', styles: { bold: true } },
  { type: 'mention', props: { kind: 'user', id: 'u1', label: '@Ayşe' } },
];
const view = { kind: 'text' as const, text: 'Birinci satır\nikinci kalın@Ayşe' };

describe('rich text cell (I3)', () => {
  it('opening and leaving a multi-line, formatted value writes nothing; a typed change writes its lines', () => {
    const onWrite = vi.fn();
    render(<TextCell prop={RICH} value={VALUE} view={view} place="table" label="Not" onWrite={onWrite} />);
    click(host.querySelector('button')!);
    const field = host.querySelector('textarea')!;
    expect(field).not.toBeNull();
    expect(field.value).toBe('Birinci satır\nikinci kalın@Ayşe');
    act(() => field.blur());
    expect(onWrite).not.toHaveBeenCalled();

    click(host.querySelector('button')!);
    const again = host.querySelector('textarea')!;
    // Shift+Enter is a new line, not the end of the edit.
    act(() => void again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })));
    expect(host.querySelector('textarea')).not.toBeNull();
    type(again, 'Birinci satır\nikinci satır\nüçüncü');
    act(() => void again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(onWrite).toHaveBeenCalledTimes(1);
    expect(onWrite).toHaveBeenCalledWith([{ type: 'text', text: 'Birinci satır\nikinci satır\nüçüncü', styles: {} }]);
  });

  it('typing back the same text writes nothing; Escape drops a change', () => {
    const onWrite = vi.fn();
    render(<TextCell prop={RICH} value={VALUE} view={view} place="table" label="Not" onWrite={onWrite} />);
    click(host.querySelector('button')!);
    const field = host.querySelector('textarea')!;
    type(field, 'x');
    type(field, 'Birinci satır\nikinci kalın@Ayşe');
    act(() => field.blur());
    click(host.querySelector('button')!);
    const again = host.querySelector('textarea')!;
    type(again, 'vazgeçildi');
    act(() => void again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onWrite).not.toHaveBeenCalled();
  });
});

describe('a field being typed in (M5)', () => {
  it('counts as a draft from its first change, and is saved when it goes away with the page', () => {
    const onWrite = vi.fn();
    const end = vi.fn();
    const begin = vi.fn(() => end);
    const NUM: PropertyDef = { id: 'n', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } };
    render(
      <DraftContext.Provider value={begin}>
        <TextCell prop={NUM} value={1} view={{ kind: 'number', text: '1', color: 'default' }} place="table" label="Sayı" onWrite={onWrite} />
      </DraftContext.Provider>,
    );
    click(host.querySelector('button')!);
    expect(begin).not.toHaveBeenCalled();
    const field = host.querySelector('input')!;
    type(field, '12');
    type(field, '125');
    expect(begin).toHaveBeenCalledTimes(1);
    // The page goes (a tab closed, back): no blur comes.
    act(() => root!.unmount());
    root = null;
    expect(onWrite).toHaveBeenCalledWith(125);
    expect(end).toHaveBeenCalledTimes(1);
  });
});

describe('list pickers apply changes to the current value (I1)', () => {
  it('a tag someone else added while the picker is open stays when this one toggles another', () => {
    const MULTI: PropertyDef = {
      id: 'tags', name: 'Etiket', type: 'multi_select',
      config: { options: [{ id: 'a', name: 'A', color: 'red' }, { id: 'b', name: 'B', color: 'blue' }, { id: 'c', name: 'C', color: 'green' }] },
    };
    const onWrite = vi.fn();
    const cell = (value: string[]) => (
      <SelectCell prop={MULTI as Extract<PropertyDef, { type: 'multi_select' }>} value={value} view={{ kind: 'empty' }} place="table" label="Etiket" onWrite={onWrite} />
    );
    render(cell(['a']));
    click(host.querySelector('button')!);
    // Another person adds C; the live re-query brings it in while the picker is open.
    render(cell(['a', 'c']));
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    click(options.find((o) => o.textContent === 'B')!);
    expect(onWrite).toHaveBeenLastCalledWith(['a', 'c', 'b']);
    // The chips show the current value too.
    expect([...document.querySelectorAll('.db-chosen .db-tag')].map((t) => t.textContent)).toEqual(['A', 'C']);
  });
});

describe('grid keyboard (M6)', () => {
  it('arrows move between the cells’ controls, Home and End to the row’s ends', () => {
    const body = document.createElement('tbody');
    body.innerHTML = `
      <tr><th><button data-nav id="t1"></button><button data-nav id="o1"></button></th><td><button data-nav id="a1"></button></td><td><div data-nav id="b1"></div></td></tr>
      <tr><th><button data-nav id="t2"></button><button data-nav id="o2"></button></th><td><button data-nav id="a2"></button></td><td><div data-nav id="b2"></div></td></tr>`;
    document.body.append(body);
    const at = (id: string) => body.querySelector<HTMLElement>(`#${id}`)!;
    expect(gridMove(body, at('t1'), 'ArrowRight')?.id).toBe('o1');
    expect(gridMove(body, at('o1'), 'ArrowRight')?.id).toBe('a1');
    expect(gridMove(body, at('a1'), 'ArrowLeft')?.id).toBe('o1');
    expect(gridMove(body, at('a1'), 'ArrowDown')?.id).toBe('a2');
    expect(gridMove(body, at('o2'), 'ArrowUp')?.id).toBe('o1');
    expect(gridMove(body, at('a2'), 'ArrowDown')).toBeNull();
    expect(gridMove(body, at('a1'), 'Home')?.id).toBe('t1');
    expect(gridMove(body, at('a1'), 'End')?.id).toBe('b1');
    expect(gridMove(body, at('a1'), 'Enter')).toBeNull();
  });
});
