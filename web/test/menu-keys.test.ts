import { describe, expect, it } from 'vitest';
import { menuMove, radioMove, tabWrap } from '../src/ui/menu-keys';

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

  it('radioMove: the arrows move the checked radio, wrapping; Home and End jump (M4)', () => {
    expect(radioMove('ArrowRight', 0, 10)).toBe(1);
    expect(radioMove('ArrowDown', 9, 10)).toBe(0);
    expect(radioMove('ArrowLeft', 0, 10)).toBe(9);
    expect(radioMove('ArrowUp', 5, 10)).toBe(4);
    expect(radioMove('Home', 5, 10)).toBe(0);
    expect(radioMove('End', 5, 10)).toBe(9);
    expect(radioMove('Enter', 5, 10)).toBeNull();
    expect(radioMove('ArrowRight', -1, 10)).toBe(1);
  });
});
