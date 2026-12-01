import { describe, expect, it } from 'vitest';
import { neighbours, peekOrder, peekStep } from '../src/database/peek/peek-nav';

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
