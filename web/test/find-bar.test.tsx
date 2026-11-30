// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeFind, FindBar, openFind, useFindOpen } from '../src/editor/FindBar';

// The find bar (Plan 3 Task 11, fix round 1): the query is searched 120 ms after typing stops; while
// the page changes the count follows within 150 ms, and within 1 s however fast others type; the
// title and body are looked up again on every search (the editor mounts after the bar can open);
// Esc closes it from any of its controls; without the CSS Custom Highlight API (jsdom here, older
// Safari) the matches are drawn as an overlay: the focus stays in the box and nothing is selected
// (a selection would move this person's cursor in the shared page).

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let page: HTMLElement;

function Host() {
  return useFindOpen() === 'p1' ? <FindBar page={page} /> : null;
}

const input = () => document.querySelector<HTMLInputElement>('.find-input')!;
const count = () => document.querySelector('[data-testid="find-count"]')?.textContent ?? '';

async function type(value: string) {
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(input(), value);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  // jsdom lays nothing out: every range is one 30 × 16 box.
  Range.prototype.getClientRects = function () {
    return [new DOMRect(10, 20, 30, 16)] as unknown as DOMRectList;
  };
  Range.prototype.getBoundingClientRect = () => new DOMRect(10, 20, 30, 16);
  page = document.createElement('div');
  page.className = 'page-scroll';
  page.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
  page.innerHTML = '<h1><span data-testid="page-title">Meyve notları</span></h1>';
  const host = document.createElement('div');
  document.body.replaceChildren(page, host);
  root = createRoot(host);
  await act(async () => root!.render(<Host />));
  await act(async () => openFind('p1'));
});

afterEach(async () => {
  await act(async () => closeFind());
  await act(async () => root?.unmount());
  root = null;
  vi.useRealTimers();
});

function addBody(text: string) {
  const body = document.createElement('div');
  body.setAttribute('data-testid', 'editor-body');
  body.innerHTML = `<p>${text}</p>`;
  page.append(body);
  return body;
}

describe('FindBar', () => {
  it('searches 120 ms after typing stops', async () => {
    addBody('Elma ve armut.');
    expect(document.activeElement).toBe(input());
    await type('elma');
    expect(count()).toBe('');
    await advance(119);
    expect(count()).toBe('');
    await advance(1);
    expect(count()).toBe('1/1');
  });

  it('finds text in a body that appeared after the bar opened', async () => {
    await type('elma');
    await advance(120);
    expect(count()).toMatch(/^(Sonuç yok|No results)$/);
    await act(async () => void addBody('Kırmızı elma.'));
    await advance(150);
    expect(count()).toBe('1/1');
  });

  it('recounts within 1 s while the page keeps changing', async () => {
    const body = addBody('elma');
    await type('elma');
    await advance(120);
    expect(count()).toBe('1/1');
    // Someone types every 100 ms, so the 150 ms quiet time never comes.
    let n = 1;
    for (let t = 0; t < 1100; t += 100) {
      await act(async () => void body.firstElementChild!.append(' elma'));
      n++;
      await advance(100);
    }
    expect(count()).not.toBe('1/1');
    expect(Number(count().split('/')[1])).toBeGreaterThan(1);
    expect(n).toBeGreaterThan(5);
  });

  it('Esc closes the bar from any of its controls', async () => {
    const close = document.querySelector<HTMLButtonElement>('.find-bar button:last-of-type')!;
    close.focus();
    await act(async () => void close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(document.querySelector('.find-bar')).toBeNull();
  });

  it('without the Highlight API it draws the matches over the page: focus stays, nothing is selected', async () => {
    expect('highlights' in CSS).toBe(false);
    addBody('elma, elma');
    await type('elma');
    await advance(120);
    expect(count()).toBe('1/2');
    await act(async () => void input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await advance(20);
    expect(count()).toBe('2/2');
    expect(document.activeElement).toBe(input());
    // Nothing in the page is selected (the box's own text selection is not the page's).
    const sel = getSelection();
    expect(sel && sel.rangeCount > 0 && page.contains(sel.getRangeAt(0).startContainer)).toBe(false);
    const marks = document.querySelectorAll('.find-overlay .find-mark');
    expect(marks.length).toBe(2);
    expect(document.querySelectorAll('.find-overlay .find-mark.current').length).toBe(1);
    // The overlay is drawn outside the page's DOM.
    expect(page.querySelector('.find-mark')).toBeNull();
  });
});
