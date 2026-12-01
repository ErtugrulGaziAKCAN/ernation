import { describe, expect, it } from 'vitest';
import { reorderKeys, reorderStep, tabMoveAfter } from '../src/database/views/ViewTabs';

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
