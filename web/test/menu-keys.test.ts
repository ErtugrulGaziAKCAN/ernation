import { describe, expect, it } from 'vitest';
import { menuMove, tabWrap } from '../src/ui/menu-keys';

describe('menu keys', () => {
  it('menuMove: arrows wrap, Home and End jump, other keys do nothing', () => {
    expect(menuMove('ArrowDown', 0, 4)).toBe(1);
    expect(menuMove('ArrowDown', 3, 4)).toBe(0);
    expect(menuMove('ArrowUp', 0, 4)).toBe(3);
    expect(menuMove('ArrowUp', 2, 4)).toBe(1);
    expect(menuMove('Home', 2, 4)).toBe(0);
    expect(menuMove('End', 0, 4)).toBe(3);
    // Focus outside the items: Down starts at the top, Up at the bottom.
    expect(menuMove('ArrowDown', -1, 4)).toBe(0);
    expect(menuMove('ArrowUp', -1, 4)).toBe(3);
    expect(menuMove('Enter', 1, 4)).toBeNull();
    expect(menuMove('ArrowDown', 0, 0)).toBeNull();
  });

  it('tabWrap: Tab from the last control goes to the first, Shift+Tab from the first to the last', () => {
    expect(tabWrap(false, 2, 3)).toBe(0);
    expect(tabWrap(true, 0, 3)).toBe(2);
    expect(tabWrap(false, 0, 3)).toBeNull();
    expect(tabWrap(true, 2, 3)).toBeNull();
    // Focus on the dialog itself (not a control): into the first or the last.
    expect(tabWrap(false, -1, 3)).toBe(0);
    expect(tabWrap(true, -1, 3)).toBe(2);
    expect(tabWrap(false, -1, 0)).toBe(-1);
  });
});
