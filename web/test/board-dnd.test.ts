import type { PropertyDef } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { cardDrop, columnDrop, columnSettings, keyTarget, LONG_PRESS_MS, touchPress, TOUCH_SLOP_PX, type BoardCard, type BoardState } from '../src/database/board/board-dnd';

// Board drag and drop (Plan 5 Task 6): where a dropped card lands (after which visible card, from
// which column into which), refusals before any request (a sorted column, a group the move cannot
// write), and a dragged column's new order.

const durum = {
  id: 'durum', name: 'Durum', type: 'status',
  config: {
    options: [
      { id: 'bsl', name: 'Başlanmadı', color: 'default' },
      { id: 'sry', name: 'Sürüyor', color: 'blue' },
      { id: 'tmm', name: 'Tamamlandı', color: 'green' },
    ],
    groups: [
      { id: 'to_do', option_ids: ['bsl'] },
      { id: 'in_progress', option_ids: ['sry'] },
      { id: 'complete', option_ids: ['tmm'] },
    ],
    default: 'bsl',
  },
} as unknown as PropertyDef;
const etiket = { id: 'etiket', name: 'Etiketler', type: 'multi_select', config: { options: [{ id: 'x', name: 'X', color: 'red' }, { id: 'y', name: 'Y', color: 'blue' }] } } as unknown as PropertyDef;
const formula = { id: 'f', name: 'Formül', type: 'formula', config: { expression: 'prop("Durum")' } } as unknown as PropertyDef;

const card = (id: string, column: string, swimlane?: string): BoardCard => ({ key: `${id}\u0000${column}\u0000${swimlane ?? ''}`, id, column, ...(swimlane === undefined ? {} : { swimlane }) });
const keyOf = (id: string, column: string) => `${id}\u0000${column}\u0000`;

function board(cards: BoardCard[], extra: Partial<BoardState> = {}): BoardState {
  return { group: { property: durum }, sorted: false, cards, canMove: () => true, ...extra };
}

describe('cardDrop', () => {
  const cards = [card('a', 'bsl'), card('b', 'bsl'), card('c', 'sry'), card('d', 'tmm'), card('e', 'tmm')];

  it('a drop into another status column returns a RowMove with from/to', () => {
    // Between d and e in Tamamlandı: after d.
    expect(cardDrop(board(cards), keyOf('a', 'bsl'), { column: 'tmm', index: 1 })).toEqual({ id: 'a', after: 'd', group: { property: 'durum', from: 'bsl', to: 'tmm' } });
    // At the top of a column: before its first card shown (P5-R81), never "first of the database".
    expect(cardDrop(board(cards), keyOf('a', 'bsl'), { column: 'sry', index: 0 })).toEqual({ id: 'a', before: 'c', group: { property: 'durum', from: 'bsl', to: 'sry' } });
    // Into the empty group: no anchor, only the value changes.
    expect(cardDrop(board([...cards]), keyOf('c', 'sry'), { column: '', index: 0 })).toEqual({ id: 'c', group: { property: 'durum', from: 'sry', to: null } });
  });

  it('a drop into a status group column (by group) returns to = group:<id>', () => {
    const byGroup = board([card('a', 'to_do'), card('b', 'complete')], { group: { property: durum, by: 'group' } });
    expect(cardDrop(byGroup, keyOf('a', 'to_do'), { column: 'complete', index: 1 })).toEqual({
      id: 'a', after: 'b', group: { property: 'durum', from: 'group:to_do', to: 'group:complete' },
    });
  });

  it('a drop within a column returns after = the card above', () => {
    const three = [card('a', 'bsl'), card('b', 'bsl'), card('c', 'bsl')];
    // a dropped below c (index 2 among b, c): after c. The source group is always sent (P5-R67).
    expect(cardDrop(board(three), keyOf('a', 'bsl'), { column: 'bsl', index: 2 })).toEqual({ id: 'a', after: 'c', group: { property: 'durum', from: 'bsl', to: 'bsl' } });
    // c to the top: before a, the column's first card.
    expect(cardDrop(board(three), keyOf('c', 'bsl'), { column: 'bsl', index: 0 })).toEqual({ id: 'c', before: 'a', group: { property: 'durum', from: 'bsl', to: 'bsl' } });
    // Where it already is: nothing moves.
    expect(cardDrop(board(three), keyOf('b', 'bsl'), { column: 'bsl', index: 1 })).toBeNull();
  });

  it('first of a status-group column, an empty one, and past the row’s own copy (P5-R81)', () => {
    const byGroup = board([card('a', 'to_do'), card('b', 'complete'), card('c', 'complete')], { group: { property: durum, by: 'group' } });
    expect(cardDrop(byGroup, keyOf('a', 'to_do'), { column: 'complete', index: 0 })).toEqual({
      id: 'a', before: 'b', group: { property: 'durum', from: 'group:to_do', to: 'group:complete' },
    });
    expect(cardDrop(byGroup, keyOf('c', 'complete'), { column: 'complete', index: 0 })).toEqual({
      id: 'c', before: 'b', group: { property: 'durum', from: 'group:complete', to: 'group:complete' },
    });
    // An empty column of a status grouped by its groups: no anchor.
    expect(cardDrop(byGroup, keyOf('a', 'to_do'), { column: 'in_progress', index: 0 })).toEqual({
      id: 'a', group: { property: 'durum', from: 'group:to_do', to: 'group:in_progress' },
    });
    // r is first in Y as well: its X copy dropped at Y's top anchors on the next card, s.
    const two = board([card('r', 'x'), card('r', 'y'), card('s', 'y')], { group: { property: etiket } });
    expect(cardDrop(two, keyOf('r', 'x'), { column: 'y', index: 0 })).toEqual({ id: 'r', before: 's', group: { property: 'etiket', from: 'x', to: 'y' } });
  });

  it('a card in two columns reordered within one column moves only that copy and names its source group (P5-R67)', () => {
    // r is in X and in Y (a multi-select); dragged below s within Y.
    const two = board([card('r', 'x'), card('q', 'x'), card('r', 'y'), card('s', 'y')], { group: { property: etiket } });
    expect(cardDrop(two, keyOf('r', 'y'), { column: 'y', index: 1 })).toEqual({ id: 'r', after: 's', group: { property: 'etiket', from: 'y', to: 'y' } });
    // The neighbour above is never the row itself (its copy in another column does not count).
    expect(cardDrop(two, keyOf('q', 'x'), { column: 'y', index: 1 })).toEqual({ id: 'q', after: 'r', group: { property: 'etiket', from: 'x', to: 'y' } });
  });

  it('a sorted board refuses an in-column reorder but allows a column change', () => {
    const sorted = board(cards, { sorted: true });
    expect(cardDrop(sorted, keyOf('a', 'bsl'), { column: 'bsl', index: 1 })).toEqual({ refused: 'sorted' });
    // A column change on a sorted board writes only the value: the database order stays (Notion; review M4).
    expect(cardDrop(sorted, keyOf('a', 'bsl'), { column: 'sry', index: 1 })).toEqual({ id: 'a', values: { durum: 'sry' }, regroup: { group: { from: 'bsl', to: 'sry' } } });
    // A multi-select card leaves only the column it was dragged from.
    const tags = board([card('r', 'x'), card('r', 'y')], { sorted: true, group: { property: etiket }, valueOf: () => ['x', 'y'] });
    expect(cardDrop(tags, keyOf('r', 'x'), { column: '', index: 0 })).toEqual({ id: 'r', values: { etiket: ['y'] }, regroup: { group: { from: 'x', to: '' } } });
  });

  it('a drop into a formula-grouped board is refused before any request', () => {
    const f = board([card('a', 'Bir'), card('b', 'İki')], { group: { property: formula } });
    expect(cardDrop(f, keyOf('a', 'Bir'), { column: 'İki', index: 0 })).toEqual({ refused: 'not_writable' });
    // A row the reader may not move (view level, locked) is refused too.
    expect(cardDrop(board(cards, { canMove: (id) => id !== 'a' }), keyOf('a', 'bsl'), { column: 'sry', index: 0 })).toEqual({ refused: 'not_writable' });
  });

  it('swimlanes: a drop into another swimlane changes the sub-group as well', () => {
    const lanes = board([card('a', 'bsl', 'x'), card('b', 'sry', 'y')], { sub_group: { property: etiket } });
    expect(cardDrop(lanes, `a\u0000bsl\u0000x`, { column: 'sry', index: 1, swimlane: 'y' })).toEqual({
      id: 'a', after: 'b', group: { property: 'durum', from: 'bsl', to: 'sry' }, sub_group: { property: 'etiket', from: 'x', to: 'y' },
    });
  });

  it('keyboard: ⌘/Ctrl+Shift+arrows give the neighbouring column or place', () => {
    const b = board(cards);
    expect(keyTarget(b, keyOf('b', 'bsl'), 'right')).toEqual({ column: 'sry', index: 1 });
    expect(keyTarget(b, keyOf('b', 'bsl'), 'up')).toEqual({ column: 'bsl', index: 0 });
    expect(keyTarget(b, keyOf('b', 'bsl'), 'down')).toBeNull();
    expect(keyTarget(b, keyOf('a', 'bsl'), 'left', ['bsl', 'sry', 'tmm'])).toBeNull();
    expect(keyTarget(b, keyOf('d', 'tmm'), 'left', ['bsl', 'sry', 'tmm'])).toEqual({ column: 'sry', index: 0 });
    // An empty column is reached too (the columns drawn, in order).
    expect(keyTarget(b, keyOf('c', 'sry'), 'right', ['bsl', 'sry', '', 'tmm'])).toEqual({ column: '', index: 0 });
  });
});

describe('columnDrop', () => {
  it('columnDrop reorders and switches sort to manual', () => {
    expect(columnDrop(['bsl', 'sry', 'tmm'], 'sry', 0)).toEqual(['sry', 'bsl', 'tmm']);
    expect(columnDrop(['bsl', 'sry', 'tmm'], 'bsl', 2)).toEqual(['sry', 'tmm', 'bsl']);
    expect(columnDrop(['bsl', 'sry', 'tmm'], 'tmm', 2)).toEqual(['bsl', 'sry', 'tmm']);
    const settings = { hidden: ['eng'], hide_empty: false, sort: 'ascending' as const, manual: ['eng', 'tmm'], colored: true };
    // The new manual order: the columns drawn, then keys only the old order held (a hidden column).
    expect(columnSettings(settings, ['sry', 'bsl', 'tmm'])).toEqual({ ...settings, sort: 'manual', manual: ['sry', 'bsl', 'tmm', 'eng'] });
  });
});

describe('touchPress (a finger on a board card)', () => {
  it('a long press starts the drag, a swipe before it scrolls, a short still press waits', () => {
    expect(LONG_PRESS_MS).toBeGreaterThanOrEqual(400);
    expect(LONG_PRESS_MS).toBeLessThanOrEqual(500);
    expect(touchPress(100, 0)).toBe('wait');
    expect(touchPress(100, TOUCH_SLOP_PX)).toBe('wait');
    expect(touchPress(100, TOUCH_SLOP_PX + 1)).toBe('scroll');
    expect(touchPress(LONG_PRESS_MS - 1, 40)).toBe('scroll');
    expect(touchPress(LONG_PRESS_MS, 3)).toBe('drag');
    expect(touchPress(LONG_PRESS_MS + 200, 3)).toBe('drag');
  });
});
