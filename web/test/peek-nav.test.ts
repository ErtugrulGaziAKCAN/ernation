import { describe, expect, it } from 'vitest';
import { focusAfterArrow, loaded, neighbours, peekOrder, peekStep, registerPeekSource, setPeekOpener, sourceOf, type PeekSource } from '../src/database/peek/peek-nav';

// The peek's previous and next row (Plan 5 Task 9): the order the view shows (groups flattened),
// and the shortcuts: ⌘⇧K / ⌘⇧J on a Mac and in the desktop app, Ctrl+Shift+K / J in other browsers,
// plus Alt+Shift+K / J there, which the browser never keeps (F28).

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

  it('peekStep: ⌘⇧ on a Mac and in the desktop app, Ctrl+Shift or Alt+Shift elsewhere', () => {
    expect(peekStep(key('j', { metaKey: true, shiftKey: true }), 'mac')).toBe(1);
    expect(peekStep(key('K', { metaKey: true, shiftKey: true }), 'mac')).toBe(-1);
    expect(peekStep(key('j', { ctrlKey: true, shiftKey: true }), 'mac')).toBe(0);
    expect(peekStep(key('J', { ctrlKey: true, shiftKey: true }), 'other')).toBe(1);
    expect(peekStep(key('K', { ctrlKey: true, shiftKey: true }), 'other')).toBe(-1);
    // Alt+Shift: what the browser leaves to the page; the key it types may be another character.
    expect(peekStep({ ...key('Ĵ', { altKey: true, shiftKey: true }), code: 'KeyJ' }, 'other')).toBe(1);
    expect(peekStep(key('k', { altKey: true, shiftKey: true }), 'other')).toBe(-1);
    // Without Alt the key is the labelled one (Turkish F, Dvorak): the physical QWERTY key does not count (review m4).
    expect(peekStep({ ...key('j', { ctrlKey: true, shiftKey: true }), code: 'KeyC' }, 'other')).toBe(1);
    expect(peekStep({ ...key('J', { metaKey: true, shiftKey: true }), code: 'KeyX' }, 'mac')).toBe(1);
    expect(peekStep({ ...key('x', { metaKey: true, shiftKey: true }), code: 'KeyJ' }, 'mac')).toBe(0);
    // Without Shift, or with both Ctrl and Alt: not the peek's.
    expect(peekStep(key('j', { ctrlKey: true }), 'other')).toBe(0);
    expect(peekStep(key('j', { ctrlKey: true, altKey: true, shiftKey: true }), 'other')).toBe(0);
    expect(peekStep(key('x', { ctrlKey: true, shiftKey: true }), 'other')).toBe(0);
  });
});

describe('the view a peek moves through (Plan 5 Task 10, N3)', () => {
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
