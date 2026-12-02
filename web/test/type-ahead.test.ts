// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTypeAhead } from '../src/ui/type-ahead';

// Keys typed while something the user asked for opens (Home's new page, an inline database's new
// row; Plan 6 Task 13): they never reach what had the focus meanwhile (the button pressed again, the
// page body), and the field that opens starts with them, as Notion's.

const key = (k: string, init: KeyboardEventInit = {}) => {
  const target = (document.activeElement as HTMLElement | null) ?? document.body;
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
};
const type = (text: string) => [...text].map((c) => key(c));

let onInput: ReturnType<typeof vi.fn<(e: Event) => void>>;
beforeEach(() => {
  vi.useFakeTimers();
  document.body.replaceChildren();
  onInput = vi.fn<(e: Event) => void>();
  document.addEventListener('input', onInput);
});
afterEach(() => {
  document.removeEventListener('input', onInput);
  vi.useRealTimers();
});

describe('type-ahead', () => {
  it('keeps printable keys and Backspace from what has the focus, and swallows Enter (no second press)', () => {
    const button = document.createElement('button');
    document.body.append(button);
    button.focus();
    const t = startTypeAhead({ target: (el) => el.classList.contains('title') });
    const events = type('Mrx');
    events.push(key('Backspace'), key('h'), key('a'), key('Enter'));
    expect(events.every((e) => e.defaultPrevented)).toBe(true);
    expect(t.text()).toBe('Mrha');
    t.stop();
  });

  it('lets shortcuts, Tab, Escape and composition through', () => {
    const t = startTypeAhead({ target: () => false });
    expect(key('n', { metaKey: true }).defaultPrevented).toBe(false);
    expect(key('k', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(key('Tab').defaultPrevented).toBe(false);
    expect(key('Escape').defaultPrevented).toBe(false);
    expect(key('a', { isComposing: true }).defaultPrevented).toBe(false);
    expect(t.text()).toBe('');
    t.stop();
  });

  it('hands the keys to the target field when it takes the focus, then lets typing go there itself', async () => {
    const t = startTypeAhead({ target: (el) => el.classList.contains('cell') });
    type('Görev');
    const input = document.createElement('input');
    input.className = 'cell';
    document.body.append(input);
    input.focus();
    await Promise.resolve();
    expect(input.value).toBe('Görev');
    expect(onInput).toHaveBeenCalled();
    expect(t.text()).toBe('');
    // Done: later keys are the field's own.
    expect(key('x').defaultPrevented).toBe(false);
  });

  it('a contenteditable target (a page title) gets the text too', async () => {
    const t = startTypeAhead({ target: (el) => el.classList.contains('title') });
    type('Başlık');
    const title = document.createElement('span');
    title.className = 'title';
    title.contentEditable = 'true';
    title.tabIndex = -1;
    document.body.append(title);
    title.focus();
    await Promise.resolve();
    expect(title.textContent).toBe('Başlık');
    expect(onInput).toHaveBeenCalled();
    t.stop();
  });

  it('another field taking the focus ends it: the user moved on and the keys go there', async () => {
    startTypeAhead({ target: (el) => el.classList.contains('cell') });
    type('ab');
    const search = document.createElement('input');
    document.body.append(search);
    search.focus();
    await Promise.resolve();
    expect(search.value).toBe('ab');
    expect(key('c').defaultPrevented).toBe(false);
  });

  it('stops by itself after a while, and stop() ends it at once', () => {
    const t = startTypeAhead({ target: () => false });
    type('a');
    vi.advanceTimersByTime(15_000);
    expect(key('b').defaultPrevented).toBe(false);
    expect(t.text()).toBe('a');
    const u = startTypeAhead({ target: () => false });
    u.stop();
    expect(key('c').defaultPrevented).toBe(false);
  });

  it('text inserted without key events (dictation, a paste-like insert) is kept too', () => {
    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    editable.tabIndex = 0;
    document.body.append(editable);
    editable.focus();
    const t = startTypeAhead({ target: () => false });
    const e = new InputEvent('beforeinput', { inputType: 'insertText', data: 'çok', bubbles: true, cancelable: true });
    editable.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(t.text()).toBe('çok');
    t.stop();
  });
});
