import { describe, expect, it } from 'vitest';
import { anyRight, isMenuKey, rowRights } from '../src/database/RowActions';

// A row's "Sil" and "Çoğalt" in views and the peek (P5-R83 I3): shown only as the server would allow.

describe('row actions', () => {
  const live = { writable: true, canAddRows: true };
  it('a reader may do neither: no menu', () => {
    for (const level of ['view', 'comment'] as const) expect(anyRight(rowRights({ level, locked: false }, { writable: true, canAddRows: false }))).toBe(false);
  });
  it('edit_content trashes an unlocked row and copies rows of a database it may add to', () => {
    expect(rowRights({ level: 'edit_content', locked: false }, live)).toEqual({ trash: true, duplicate: true });
    // A locked row: only full trashes it (the server's rule, P4-R14).
    expect(rowRights({ level: 'edit_content', locked: true }, live).trash).toBe(false);
    expect(rowRights({ level: 'full', locked: true }, live).trash).toBe(true);
  });
  it('a database in the trash allows neither', () => {
    expect(rowRights({ level: 'full', locked: false }, { writable: false, canAddRows: false })).toEqual({ trash: false, duplicate: false });
  });
  it('ContextMenu and Shift+F10 open the menu from the keyboard', () => {
    const k = (key: string, shiftKey = false) => ({ key, shiftKey, metaKey: false, ctrlKey: false, altKey: false });
    expect(isMenuKey(k('ContextMenu'))).toBe(true);
    expect(isMenuKey(k('F10', true))).toBe(true);
    expect(isMenuKey(k('F10'))).toBe(false);
  });
});
