import { describe, expect, it } from 'vitest';
import { focusAfterArrow, loaded, neighbours, NEXT_PAGE_TRIES, nextRow, peekKeys, peekOrder, peekStep, registerPeekSource, rowOrder, setDrawnOrder, setPeekOpener, sourceOf, type PeekSource } from '../src/database/peek/peek-nav';
import { peekMode, sidePeekBeside } from '../src/database/peek/peek-nav';

// The peek's previous and next row (Plan 5 Task 9): the order the view shows (groups flattened),
// and the shortcuts: ⌘⇧K / ⌘⇧J on a Mac and in the desktop app, Ctrl+Shift+K / J in other browsers
// (F28), each with a second chord no browser or system keeps: ⌃⇧ on a Mac, Alt alone elsewhere
// (never Alt+Shift, Windows' keyboard layout switch, P5-R83 M5).

const key = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
  key, code: `Key${key.toUpperCase()}`, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods,
});

describe('peek navigation', () => {
  it('neighbours of the first row has no prev', () => {
    expect(neighbours(['a', 'b', 'c'], 'a')).toEqual({ prev: null, next: 'b' });
    expect(neighbours(['a', 'b', 'c'], 'c')).toEqual({ prev: 'b', next: null });
    expect(neighbours(['a'], 'a')).toEqual({ prev: null, next: null });
    // A row the order does not hold (filtered out meanwhile): nowhere to go.
    expect(neighbours(['a', 'b'], 'z')).toEqual({ prev: null, next: null });
  });

  it('neighbours follow the flattened group order', () => {
    // A row in two groups (a multi-select grouping, P5-R63) shows twice: its first place counts.
    const entries = [
      { row: { id: 'r2' }, group: 'g1' },
      { row: { id: 'r1' }, group: 'g1' },
      { row: { id: 'r3' }, group: 'g2' },
      { row: { id: 'r2' }, group: 'g2' },
      { row: { id: 'r4' }, group: 'g2' },
    ];
    const order = peekOrder(entries);
    expect(order).toEqual(['r2', 'r1', 'r3', 'r4']);
    expect(neighbours(order, 'r1')).toEqual({ prev: 'r2', next: 'r3' });
    expect(neighbours(order, 'r3')).toEqual({ prev: 'r1', next: 'r4' });
  });

  it('loaded waits for a page another caller is loading (the table under the peek)', async () => {
    let state = { loadingMore: true };
    const listeners = new Set<() => void>();
    const store = { getState: () => state as never, subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)) };
    let done = false;
    const p = loaded(store).then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    state = { loadingMore: false };
    for (const l of [...listeners]) l();
    await p;
    expect(done).toBe(true);
    expect(listeners.size).toBe(0);
    await loaded(store);
  });

  it('nextRow asks again for a next page whose answer a re-read dropped (the socket\u2019s first open, CI 46868474550)', async () => {
    const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: `r${from + i}` }));
    let state = { rows: ids(1, 100), hasMore: true, loadingMore: false };
    const listeners = new Set<() => void>();
    const emit = () => [...listeners].forEach((l) => l());
    // Every answer is dropped (as db-store's loadMore does when a re-read moved its epoch) until `keep`.
    let calls = 0;
    let keepFrom = 2;
    const store = {
      getState: () => state as never,
      subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
      loadMore: async () => {
        calls++;
        state = { ...state, loadingMore: true };
        emit();
        await Promise.resolve();
        state = { ...state, loadingMore: false, rows: calls >= keepFrom ? ids(1, 200) : state.rows };
        emit();
      },
    };
    expect(await nextRow(store, 'r100')).toBe('r101');
    expect(calls).toBe(2);
    // A row with a next one held: no page is read.
    expect(await nextRow(store, 'r150')).toBe('r151');
    expect(calls).toBe(2);
    // Answers dropped every time: it gives up after a few tries, at the same row.
    state = { rows: ids(1, 100), hasMore: true, loadingMore: false };
    calls = 0;
    keepFrom = Infinity;
    expect(await nextRow(store, 'r100')).toBeNull();
    expect(calls).toBe(NEXT_PAGE_TRIES);
    // At the view's end nothing is read.
    state = { rows: ids(1, 100), hasMore: false, loadingMore: false };
    calls = 0;
    expect(await nextRow(store, 'r100')).toBeNull();
    expect(calls).toBe(0);
  });

  it('focusAfterArrow: lost focus goes to the panel; a render while the next page loads keeps watching (re-review N1)', () => {
    // No arrow pressed: nothing to do.
    expect(focusAfterArrow(null, 'r1', 'lost')).toEqual({ panel: false, watching: false });
    // "Next" at the end of the loaded rows: a render during loadMore (same row, arrow still focused) keeps the watch…
    expect(focusAfterArrow('r100', 'r100', 'kept')).toEqual({ panel: false, watching: true });
    // …so when the arrow then turns disabled and the browser drops focus, the panel takes it.
    expect(focusAfterArrow('r100', 'r100', 'lost')).toEqual({ panel: true, watching: false });
    // The row moved and focus stayed on a working arrow: the press is over.
    expect(focusAfterArrow('r1', 'r2', 'kept')).toEqual({ panel: false, watching: false });
    // The row moved to the first one and the arrow turned disabled: the panel takes focus.
    expect(focusAfterArrow('r2', 'r1', 'lost')).toEqual({ panel: true, watching: false });
  });

  it('peekStep: ⌘⇧ or ⌃⇧ on a Mac and in the desktop app, Ctrl+Shift or Alt alone elsewhere (P5-R83 M5)', () => {
    expect(peekStep(key('j', { metaKey: true, shiftKey: true }), 'mac')).toBe(1);
    expect(peekStep(key('K', { metaKey: true, shiftKey: true }), 'mac')).toBe(-1);
    // ⌃⇧: when the browser keeps ⌘⇧J (Chrome's Downloads, Firefox's Browser Console).
    expect(peekStep(key('j', { ctrlKey: true, shiftKey: true }), 'mac')).toBe(1);
    expect(peekStep(key('j', { ctrlKey: true, metaKey: true, shiftKey: true }), 'mac')).toBe(0);
    expect(peekStep(key('j', { altKey: true, metaKey: true, shiftKey: true }), 'mac')).toBe(0);
    expect(peekStep(key('J', { ctrlKey: true, shiftKey: true }), 'other')).toBe(1);
    expect(peekStep(key('K', { ctrlKey: true, shiftKey: true }), 'other')).toBe(-1);
    // Alt alone: what the browser leaves to the page; the key it types may be another character.
    expect(peekStep({ ...key('∆', { altKey: true }), code: 'KeyJ' }, 'other')).toBe(1);
    expect(peekStep(key('k', { altKey: true }), 'other')).toBe(-1);
    // Alt+Shift is Windows' keyboard layout switch: never the peek's.
    expect(peekStep(key('k', { altKey: true, shiftKey: true }), 'other')).toBe(0);
    expect(peekStep(key('j', { altKey: true, shiftKey: true }), 'mac')).toBe(0);
    expect(peekKeys('other', 1, 'ya da')).toEqual({ shown: 'Ctrl+Shift+J ya da Alt+J', aria: 'Control+Shift+J Alt+J' });
    expect(peekKeys('mac', -1, 'or')).toEqual({ shown: '⌘⇧K or ⌃⇧K', aria: 'Meta+Shift+K Control+Shift+K' });
    // Without Alt the key is the labelled one (Turkish F, Dvorak): the physical QWERTY key does not count (review m4).
    expect(peekStep({ ...key('j', { ctrlKey: true, shiftKey: true }), code: 'KeyC' }, 'other')).toBe(1);
    expect(peekStep({ ...key('J', { metaKey: true, shiftKey: true }), code: 'KeyX' }, 'mac')).toBe(1);
    expect(peekStep({ ...key('x', { metaKey: true, shiftKey: true }), code: 'KeyJ' }, 'mac')).toBe(0);
    // Ctrl without Shift, or with both Ctrl and Alt: not the peek's.
    expect(peekStep(key('j', { ctrlKey: true }), 'other')).toBe(0);
    expect(peekStep(key('j'), 'other')).toBe(0);
    expect(peekStep(key('j', { ctrlKey: true, altKey: true, shiftKey: true }), 'other')).toBe(0);
    expect(peekStep(key('x', { ctrlKey: true, shiftKey: true }), 'other')).toBe(0);
  });
});

describe('the view a peek moves through (Plan 5 Task 10, N3)', () => {
  it('a view that draws its rows in its own order (a calendar) is walked in that order; without it, the store\u2019s (review M4)', () => {
    const store = { getState: () => ({ rows: [{ id: 'b' }, { id: 'a' }, { id: 'c' }] }) } as never;
    expect(rowOrder(store)).toEqual(['b', 'a', 'c']);
    setDrawnOrder(store, ['a', 'b', 'c', 'undated']);
    expect(rowOrder(store)).toEqual(['a', 'b', 'c', 'undated']);
    setDrawnOrder(store, null);
    expect(rowOrder(store)).toEqual(['b', 'a', 'c']);
  });

  it('an opener that stops showing is let go (its store is not kept, review M8)', () => {
    const one = source(['r1']);
    const off = registerPeekSource(one);
    setPeekOpener(one);
    off();
    const again = registerPeekSource(one);
    // Registered again, it is no longer the opener: the last registered holding the row is found.
    const other = source(['r1']);
    const off2 = registerPeekSource(other);
    expect(sourceOf('r1')).toBe(other);
    off2();
    again();
  });

  const source = (rows: string[]): PeekSource => ({ store: { hasRow: (id: string) => rows.includes(id) } as never, mode: () => 'side' });

  it('two blocks of one database: the row walks the rows of the block it was opened from', () => {
    const first = source(['r1', 'r2']);
    const second = source(['r1', 'r3']);
    const offs = [registerPeekSource(first), registerPeekSource(second)];
    // Without an opener, the last registered view that holds the row.
    expect(sourceOf('r1')).toBe(second);
    setPeekOpener(first);
    expect(sourceOf('r1')).toBe(first);
    // A row the opener does not hold falls back to the others.
    expect(sourceOf('r3')).toBe(second);
    // An opener that stopped showing counts no more.
    offs[0]!();
    expect(sourceOf('r1')).toBe(second);
    offs[1]!();
    setPeekOpener(null);
  });
});

describe('sidePeekBeside (Plan 6 Task 5 review round 1, finding 5)', () => {
  it('keeps the comments panel inside the page area: a wide peek narrows, a narrow area takes the panel inside', () => {
    // Closed: the peek keeps its width.
    expect(sidePeekBeside(1200, 1200, false, 400)).toEqual({ width: 1200, inside: false });
    // 1,440 px window, 1,200 px area, a 1,200 px peek: the panel's 400 px come off the peek.
    expect(sidePeekBeside(1200, 1200, true, 400)).toEqual({ width: 800, inside: false });
    // Room for both: nothing changes.
    expect(sidePeekBeside(600, 1200, true, 400)).toEqual({ width: 600, inside: false });
    // Less than MIN_PEEK left beside a 400 px panel: the panel goes inside the peek (as in the center peek).
    expect(sidePeekBeside(700, 800, true, 400)).toEqual({ width: 700, inside: true });
  });
});

describe('peek mode on phones (mobile web plan R4)', () => {
  it('peek mode is center on phones whatever the view says', () => {
    expect(peekMode('side', true)).toBe('center');
    expect(peekMode('center', true)).toBe('center');
    expect(peekMode('side', false)).toBe('side');
    expect(peekMode('center', false)).toBe('center');
  });
});
