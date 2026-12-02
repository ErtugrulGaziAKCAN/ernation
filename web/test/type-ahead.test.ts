// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toasts = vi.hoisted(() => [] as string[]);
vi.mock('../src/ui/toast', () => ({ toast: (t: string) => void toasts.push(t) }));

import { startTypeAhead, STOP_AFTER_MS } from '../src/ui/type-ahead';

// Keys typed while something the user asked for opens (Home's new page, a table's new row; Plan 6
// Task 13, fix round 1): the keyboard goes to an off-screen textarea in the press's own handler, so
// the browser writes into it as it would into the field (IME, dead keys, AltGr: e2e covers those);
// the field that opens starts with that text, handed over exactly once, never to another field.

const proxy = () => document.querySelector<HTMLTextAreaElement>('textarea.type-ahead-proxy');
/** The browser typing into the focused proxy. */
function type(text: string) {
  const p = document.activeElement as HTMLTextAreaElement;
  expect(p).toBe(proxy());
  p.value += text;
  p.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
}
function field(cls: string, tag: 'input' | 'span' = 'input'): HTMLElement {
  const el = document.createElement(tag);
  el.className = cls;
  if (tag === 'span') {
    el.contentEditable = 'true';
    el.tabIndex = -1;
  }
  document.body.append(el);
  return el;
}
const settle = () => Promise.resolve().then(() => undefined);
const isCell = (el: HTMLElement) => el.classList.contains('cell');
const isTitle = (el: HTMLElement) => el.classList.contains('title');

let onInput: ReturnType<typeof vi.fn<(e: Event) => void>>;
beforeEach(() => {
  vi.useFakeTimers();
  document.body.replaceChildren();
  toasts.length = 0;
  onInput = vi.fn<(e: Event) => void>();
  document.addEventListener('input', onInput);
});
afterEach(() => {
  document.removeEventListener('input', onInput);
  vi.useRealTimers();
});

describe('type-ahead', () => {
  it('takes the focus into an off-screen textarea at once, away from the button pressed', () => {
    const button = document.createElement('button');
    document.body.append(button);
    button.focus();
    const t = startTypeAhead({ target: isTitle });
    expect(document.activeElement).toBe(proxy());
    expect(proxy()!.getAttribute('aria-label')).toBeTruthy();
    t.stop('failed');
    // Nothing handed over: the focus is back on the button.
    expect(document.activeElement).toBe(button);
    expect(proxy()).toBeNull();
  });

  it('hands the text to the target field when it takes the focus, once, as typing (input events)', async () => {
    startTypeAhead({ target: isCell });
    type('Görev @#');
    const input = field('cell') as HTMLInputElement;
    input.focus();
    await settle();
    expect(input.value).toBe('Görev @#');
    expect(onInput).toHaveBeenCalled();
    expect(proxy()).toBeNull();
  });

  it('a contenteditable title gets it too, without newlines', async () => {
    startTypeAhead({ target: isTitle });
    type('Baş\nlık');
    const title = field('title', 'span');
    title.focus();
    await settle();
    expect(title.textContent).toBe('Başlık');
  });

  it('two presses while the first waits (a double "Yeni"): one owner, the text goes in exactly once', async () => {
    startTypeAhead({ target: isCell });
    type('ab');
    startTypeAhead({ target: isCell });
    expect(document.querySelectorAll('textarea.type-ahead-proxy')).toHaveLength(1);
    type('c');
    const first = field('cell') as HTMLInputElement;
    first.focus();
    await settle();
    expect(first.value).toBe('abc');
    // The second row's cell opening later gets nothing more.
    const second = field('cell') as HTMLInputElement;
    second.focus();
    await settle();
    expect(second.value).toBe('');
  });

  it('"Yeni" then ⌘N: the newest press owns the text; the row cell opening first gets nothing, the title gets it once', async () => {
    startTypeAhead({ target: isCell });
    type('ab');
    startTypeAhead({ target: isTitle });
    type('c');
    const cell = field('cell') as HTMLInputElement;
    cell.focus();
    await settle();
    expect(cell.value).toBe('');
    const title = field('title', 'span');
    title.focus();
    await settle();
    expect(title.textContent).toBe('abc');
  });

  it('a press on a button meanwhile (the same "Yeni sayfa" again) leaves typing in the proxy', async () => {
    const t = startTypeAhead({ target: isTitle });
    type('a');
    const button = document.createElement('button');
    document.body.append(button);
    button.focus();
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(proxy());
    type('b');
    expect(proxy()!.value).toBe('ab');
    t.stop('failed');
  });

  it('another field taking the focus (a password field, a dialog) gets nothing; the text waits for the target', async () => {
    startTypeAhead({ target: isTitle });
    type('xyz');
    const password = document.createElement('input');
    password.type = 'password';
    document.body.append(password);
    password.focus();
    await settle();
    expect(password.value).toBe('');
    expect(proxy()).toBeNull();
    const title = field('title', 'span');
    title.focus();
    await settle();
    expect(title.textContent).toBe('xyz');
  });

  it('Enter is recorded, not pressed: nothing after it is kept, and the target gets it after the text', async () => {
    startTypeAhead({ target: isCell });
    type('Görev');
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    proxy()!.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(proxy()!.readOnly).toBe(true);
    const input = field('cell') as HTMLInputElement;
    const keys: string[] = [];
    input.addEventListener('keydown', (e) => keys.push(e.key));
    input.focus();
    await settle();
    expect(input.value).toBe('Görev');
    expect(keys).toEqual(['Enter']);
  });

  it('an Enter inside a composition (an IME confirming) is the browser\'s, not ours', () => {
    const t = startTypeAhead({ target: isCell });
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
    proxy()!.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    expect(proxy()!.readOnly).toBe(false);
    t.stop('failed');
  });

  it('when the target never comes, the focus goes back and a notice shows the text (never lost silently)', () => {
    const editor = document.createElement('div');
    editor.tabIndex = 0;
    document.body.append(editor);
    editor.focus();
    startTypeAhead({ target: isCell });
    type('kayıp');
    vi.advanceTimersByTime(STOP_AFTER_MS + 1);
    expect(document.activeElement).toBe(editor);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain('kayıp');
    expect(proxy()).toBeNull();
  });

  it('a failed request stops it without a second notice; a stop by a superseded press does nothing', () => {
    const a = startTypeAhead({ target: isCell });
    type('a');
    const b = startTypeAhead({ target: isTitle });
    a.stop();
    expect(proxy()).not.toBeNull();
    b.stop('failed');
    expect(proxy()).toBeNull();
    expect(toasts).toEqual([]);
  });
});
