// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { PropertyDef } from '@ernation/shared';
import { keyAction, navKey, pasteValue } from '../src/database/table/grid-keys';

// The table's keys and sizes (Plan 5 Task 5, fix round 1): paste into a cell (review M3), a
// checkbox's clear key (M4) and the focus key per entry (P5-R63).

const k = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });
const SELECT = { id: 'sel', name: 'Durum', type: 'select', config: { options: [{ id: 'o1', name: 'Açık', color: 'blue' }, { id: 'o2', name: 'Kapalı', color: 'gray' }] } } as PropertyDef;
const MULTI = { id: 'tag', name: 'Etiketler', type: 'multi_select', config: { options: [{ id: 't1', name: 'Tasarım', color: 'purple' }, { id: 't2', name: 'Arka uç', color: 'red' }] } } as PropertyDef;

describe('paste into a cell (review M3)', () => {
  it('text, numbers and links as their field parses them; options by name; checkboxes by yes and no; other types none', () => {
    expect(pasteValue({ id: 'title', name: 'Ad', type: 'title', config: {} } as PropertyDef, 'Yeni ad\n')).toBe('Yeni ad');
    expect(pasteValue({ id: 'n', name: 'Sayı', type: 'number', config: {} } as PropertyDef, '1.234,5')).toBe(1234.5);
    expect(pasteValue({ id: 'n', name: 'Sayı', type: 'number', config: {} } as PropertyDef, 'abc')).toBeUndefined();
    expect(pasteValue({ id: 'u', name: 'Site', type: 'url', config: {} } as PropertyDef, ' https://ornek.test ')).toBe('https://ornek.test');
    expect(pasteValue(SELECT, 'kapalı')).toBe('o2');
    expect(pasteValue(SELECT, 'Bilinmeyen')).toBeUndefined();
    expect(pasteValue(SELECT, '')).toBeNull();
    expect(pasteValue(MULTI, 'Tasarım, arka uç, Yok')).toEqual(['t1', 't2']);
    // Text naming no option leaves the cell as it is (re-review M-r2); empty text clears it.
    expect(pasteValue(MULTI, 'Hiçbiri, Yok')).toBeUndefined();
    expect(pasteValue(MULTI, '')).toEqual([]);
    expect(pasteValue({ id: 'c', name: 'Onay', type: 'checkbox', config: {} } as PropertyDef, 'Evet')).toBe(true);
    expect(pasteValue({ id: 'c', name: 'Onay', type: 'checkbox', config: {} } as PropertyDef, 'false')).toBe(false);
    expect(pasteValue({ id: 'd', name: 'Tarih', type: 'date', config: {} } as PropertyDef, '2026-12-01')).toBeUndefined();
  });
});

describe('keys on a cell', () => {
  it('Backspace on a checkbox clears it; Space toggles it natively (review M4)', () => {
    document.body.innerHTML = '<table><tbody><tr data-key="r1"><td data-property="c"><input type="checkbox" data-nav data-testid="db-cell-value" id="c"></td></tr></tbody></table>';
    const box = document.getElementById('c')!;
    expect(keyAction(box, k('Backspace'), 'mac')).toBe('clear');
    expect(keyAction(box, k(' '), 'mac')).toBeNull();
    expect(keyAction(box, k('x'), 'mac')).toBeNull();
  });

  it('the focus key is per entry: a row drawn in two groups has two (P5-R63)', () => {
    document.body.innerHTML = `<table><tbody>
      <tr data-row="x" data-key="a\u0001x"><td data-property="p"><button data-nav id="one"></button></td></tr>
      <tr data-row="x" data-key="b\u0001x"><td data-property="p"><button data-nav id="two"></button></td></tr></tbody></table>`;
    expect(navKey(document.getElementById('one')!)).not.toBe(navKey(document.getElementById('two')!));
  });
});
