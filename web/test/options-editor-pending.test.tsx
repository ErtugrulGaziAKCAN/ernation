// @vitest-environment jsdom
import './jsdom-editor-env';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PropertyDef } from '@ernation/shared';

// The options editor shows an edit until its save answers (P4-R81 N2): when the first of two quick
// edits answers and the property comes back from the server with only that one, the second, still
// on its way, stays on screen.

vi.mock('../src/ui/toast', () => ({ toast: () => undefined, Toasts: () => null }));
const { OptionsEditor } = await import('../src/database/OptionsEditor');

type Select = Extract<PropertyDef, { type: 'select' }>;
const prop = (names: string[]): Select => ({ id: 's', name: 'Öncelik', type: 'select', config: { options: names.map((n) => ({ id: n.toLowerCase(), name: n, color: 'default' })) } });

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  document.body.replaceChildren();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const shown = () => [...host.querySelectorAll<HTMLElement>('.db-opt-row')].map((r) => r.dataset.option);
function type(input: HTMLInputElement, text: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
}

describe('OptionsEditor', () => {
  it('a pending edit stays visible when an earlier one answers', async () => {
    const answers: ((ok: boolean) => void)[] = [];
    const onEdit = vi.fn(() => new Promise<boolean>((r) => answers.push(r)));
    const render = (p: Select) => act(() => root.render(<OptionsEditor prop={p} onEdit={onEdit} countRows={async () => 0} />));
    render(prop(['X']));
    act(() => host.querySelector<HTMLButtonElement>('.db-opt-head button')!.click());
    const input = host.querySelector<HTMLInputElement>('input.db-opt-new')!;
    act(() => type(input, 'A'));
    act(() => type(input, 'B'));
    expect(shown()).toEqual(['X', 'A', 'B']);
    // The first save answers; the store now holds A, not yet B.
    render(prop(['X', 'A']));
    await act(async () => answers[0]!(true));
    expect(shown()).toEqual(['X', 'A', 'B']);
    // The second is refused: it disappears.
    await act(async () => answers[1]!(false));
    expect(shown()).toEqual(['X', 'A']);
  });
});
