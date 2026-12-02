import { describe, expect, it } from 'vitest';
import { drawnTabs, reorderKeys, reorderStep, tabKey, tabMoveAfter, tabsThatFit } from '../src/database/views/ViewTabs';

// Moving view tabs and properties (Plan 5 Task 3): where a dropped tab goes, and the keyboard move,
// ⌘⇧←/→ on a Mac and Ctrl+Shift elsewhere (Alt+←/→ is the browser's Back and Forward on Windows
// and Linux, re-review of fix round 1).

const key = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
  key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods,
});

describe('view tab moves', () => {
  it('reorderStep: ⌘⇧ on a Mac, Ctrl+Shift elsewhere; Alt or a missing modifier does nothing', () => {
    expect(reorderStep(key('ArrowRight', { metaKey: true, shiftKey: true }), 'mac', 'ArrowLeft', 'ArrowRight')).toBe(1);
    expect(reorderStep(key('ArrowLeft', { metaKey: true, shiftKey: true }), 'mac', 'ArrowLeft', 'ArrowRight')).toBe(-1);
    expect(reorderStep(key('ArrowLeft', { ctrlKey: true, shiftKey: true }), 'mac', 'ArrowLeft', 'ArrowRight')).toBe(0);
    expect(reorderStep(key('ArrowUp', { ctrlKey: true, shiftKey: true }), 'other', 'ArrowUp', 'ArrowDown')).toBe(-1);
    expect(reorderStep(key('ArrowDown', { ctrlKey: true, shiftKey: true }), 'other', 'ArrowUp', 'ArrowDown')).toBe(1);
    expect(reorderStep(key('ArrowLeft', { altKey: true }), 'other', 'ArrowLeft', 'ArrowRight')).toBe(0);
    expect(reorderStep(key('ArrowLeft', { ctrlKey: true }), 'other', 'ArrowLeft', 'ArrowRight')).toBe(0);
    expect(reorderStep(key('ArrowLeft', { ctrlKey: true, shiftKey: true, altKey: true }), 'other', 'ArrowLeft', 'ArrowRight')).toBe(0);
  });

  it('tabKey: plain arrows, Home and End move focus; ⌘←/→ and Ctrl+←/→ stay the browser’s (re-review 2, M-a)', () => {
    expect(tabKey(key('ArrowLeft'), 'mac', true)).toEqual({ focus: 'prev' });
    expect(tabKey(key('ArrowRight'), 'other', false)).toEqual({ focus: 'next' });
    expect(tabKey(key('Home'), 'mac', true)).toEqual({ focus: 'first' });
    expect(tabKey(key('End'), 'mac', true)).toEqual({ focus: 'last' });
    // Back and Forward: ⌘←/→ on a Mac, Alt+←/→ elsewhere; Ctrl+←/→ and other chords are left alone too.
    expect(tabKey(key('ArrowLeft', { metaKey: true }), 'mac', true)).toBeNull();
    expect(tabKey(key('ArrowRight', { metaKey: true }), 'mac', true)).toBeNull();
    expect(tabKey(key('ArrowLeft', { ctrlKey: true }), 'other', true)).toBeNull();
    expect(tabKey(key('ArrowLeft', { altKey: true }), 'other', true)).toBeNull();
    expect(tabKey(key('ArrowLeft', { shiftKey: true }), 'other', true)).toBeNull();
    expect(tabKey(key('a'), 'other', true)).toBeNull();
    // The move chord moves with `edit`, and does nothing (not even focus) without it.
    expect(tabKey(key('ArrowRight', { metaKey: true, shiftKey: true }), 'mac', true)).toEqual({ move: 1 });
    expect(tabKey(key('ArrowLeft', { ctrlKey: true, shiftKey: true }), 'other', true)).toEqual({ move: -1 });
    expect(tabKey(key('ArrowLeft', { ctrlKey: true, shiftKey: true }), 'other', false)).toBeNull();
  });

  it('reorderKeys names the keys for aria-keyshortcuts', () => {
    expect(reorderKeys('mac', 'ArrowLeft', 'ArrowRight')).toBe('Meta+Shift+ArrowLeft Meta+Shift+ArrowRight');
    expect(reorderKeys('other', 'ArrowUp', 'ArrowDown')).toBe('Control+Shift+ArrowUp Control+Shift+ArrowDown');
  });

  it('tabMoveAfter: before the first is first; a drop where it already is changes nothing', () => {
    expect(tabMoveAfter(['a', 'b', 'c'], 'c', 'a', 'before')).toBeNull();
    expect(tabMoveAfter(['a', 'b', 'c'], 'a', 'b', 'after')).toBe('b');
    expect(tabMoveAfter(['a', 'b', 'c'], 'b', 'a', 'after')).toBeUndefined();
    expect(tabMoveAfter(['a', 'b', 'c'], 'b', 'b', 'before')).toBeUndefined();
  });
});

describe('tabsThatFit (Task 12 merge: the shown tab is wider by its menu)', () => {
  const views = ['a', 'b', 'c', 'd', 'e', 'f'];
  const width = (v: string, shown: boolean) => 100 + (shown ? 28 : 0) + (v === 'e' ? 40 : 0);
  it('counts the shown tab at its shown width, in the last place when it is further', () => {
    // Everything: 6 × 100 + 28 + 40 = 668.
    expect(tabsThatFit(views, 0, 668, width)).toBe(6);
    expect(tabsThatFit(views, 0, 667, width)).toBe(5);
    // e shown (140 + 28) drawn last after the first three: 300 + 168 = 468 fits 4, 467 does not.
    expect(tabsThatFit(views, 4, 468, width)).toBe(4);
    expect(tabsThatFit(views, 4, 467, width)).toBe(3);
    expect(drawnTabs(views, 4, 3)).toEqual(['a', 'b', 'e']);
    expect(tabsThatFit(views, 4, 10, width)).toBe(1);
  });
});
