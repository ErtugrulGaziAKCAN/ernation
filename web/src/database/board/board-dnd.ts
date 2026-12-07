import { groupChange, STATUS_GROUP_PREFIX, type GroupBy, type GroupSettings, type PropertyDef, type RowMove } from '@ernation/shared';
import type { Regroup } from '../db-store';

// Where a dragged board card lands (Plan 5 Task 6, F23), pure so it is unit tested
// (web/test/board-dnd.test.ts). A card is one entry of the view (a row in two columns of a
// multi-value grouping is two cards, P5-R63); a drop names the column (and swimlane) and the
// place among the cards drawn there. The move is placed after the visible card above (Task 2's
// moves API takes visible neighbours only), at the top of a column before the first card shown
// there, or with no anchor in an empty column (P5-R81), and always names the group it leaves,
// even within its own column, so the store moves only that copy (P5-R67). A status board grouped
// by its groups (`by: 'group'`) moves into `group:<id>` (the group's first option, Notion). A
// sorted board keeps its order inside a column; a column change there writes only the grouped value
// (the database order stays, review M4); a group the move cannot write (a formula, a date, a
// number, a text) is refused before any request.

export type BoardCard = { key: string; id: string; column: string; swimlane?: string };
export type BoardGrouping = { property: PropertyDef; by?: GroupBy['by'] };
export type BoardState = {
  group: BoardGrouping;
  /** The swimlanes' grouping, when the board is sub-grouped. */
  sub_group?: BoardGrouping | null;
  /** The view (or the reader's draft) sorts the cards: a column keeps the sort's order. */
  sorted: boolean;
  /** Every card drawn, column by column (swimlane by swimlane), top to bottom; cards not loaded are not here. */
  cards: readonly BoardCard[];
  /** The reader may move this row (their level on it, not locked). */
  canMove(id: string): boolean;
  /** A row's value of a property as shown (a sorted board's column change writes it, review M4). */
  valueOf?(id: string, property: string): unknown;
};
export type DropOver = { column: string; index: number; swimlane?: string };
export type Refused = { refused: 'sorted' | 'not_writable' };
/** A sorted board's column change: only the grouped values are written; the database order stays (Notion; review M4). */
export type ValueDrop = { id: string; values: Record<string, unknown>; regroup: Regroup };

/** A group key as a move names it: null for the empty group, `group:<id>` for a status board grouped by its groups. */
export function moveKey(g: BoardGrouping, key: string): string | null {
  if (key === '') return null;
  return g.property.type === 'status' && g.by === 'group' ? `${STATUS_GROUP_PREFIX}${key}` : key;
}

/** Whether a move from `from` into `to` can be written (a value that puts the row there exists). */
export function canWriteGroup(g: BoardGrouping, from: string, to: string): boolean {
  if (from === to) return true;
  const target = moveKey(g, to);
  return groupChange(g.property, target?.startsWith(STATUS_GROUP_PREFIX) ? 'group' : g.by, null, moveKey(g, from), target).ok;
}

/** Whether a new row can be put in group `key` (a value that puts it there exists: not a formula, date, number or text group). */
export function canAddTo(g: BoardGrouping, key: string): boolean {
  const to = moveKey(g, key);
  return groupChange(g.property, to?.startsWith(STATUS_GROUP_PREFIX) ? 'group' : g.by, null, null, to).ok;
}

const laneOf = (c: BoardCard) => c.swimlane ?? '';

/**
 * The move a drop makes: null when the card stays where it is; a refusal for a sorted column or a
 * group the move cannot write (or a row the reader may not move).
 */
export function cardDrop(state: BoardState, card: string, over: DropOver): RowMove | ValueDrop | Refused | null {
  const dragged = state.cards.find((c) => c.key === card);
  if (!dragged || !state.canMove(dragged.id)) return { refused: 'not_writable' };
  const lane = state.sub_group ? (over.swimlane ?? laneOf(dragged)) : '';
  const inCell = (c: BoardCard) => c.column === over.column && (!state.sub_group || laneOf(c) === lane);
  const sameCell = inCell(dragged);
  const others = state.cards.filter((c) => inCell(c) && c.key !== card);
  const index = Math.max(0, Math.min(over.index, others.length));
  if (sameCell) {
    const at = state.cards.filter(inCell).findIndex((c) => c.key === card);
    if (at === index) return null;
    if (state.sorted) return { refused: 'sorted' };
  }
  if (!canWriteGroup(state.group, dragged.column, over.column)) return { refused: 'not_writable' };
  if (state.sub_group && !canWriteGroup(state.sub_group, laneOf(dragged), lane)) return { refused: 'not_writable' };
  if (state.sorted) {
    // The sort places the card in its new column: only the value changes, never the database order.
    const values: Record<string, unknown> = {};
    const regroup: Regroup = {};
    for (const [g, from, to, field] of [
      [state.group, dragged.column, over.column, 'group'],
      [state.sub_group, laneOf(dragged), lane, 'sub_group'],
    ] as const) {
      if (!g || from === to) continue;
      const target = moveKey(g, to);
      const current = Object.hasOwn(values, g.property.id) ? values[g.property.id] : (state.valueOf?.(dragged.id, g.property.id) ?? null);
      const change = groupChange(g.property, target?.startsWith(STATUS_GROUP_PREFIX) ? 'group' : g.by, current, moveKey(g, from), target);
      if (!change.ok) return { refused: 'not_writable' };
      values[g.property.id] = change.value;
      regroup[field] = { from, to };
    }
    return { id: dragged.id, values, regroup };
  }
  // The visible card above the place, never the row itself (its copy in another column). At the top
  // of a column: before the first card shown there (P5-R81: the server never works out which rows
  // are in a column), and with no card in the column no anchor at all (only the value changes).
  let after: string | null = null;
  for (let i = index - 1; i >= 0 && after === null; i--) if (others[i]!.id !== dragged.id) after = others[i]!.id;
  const first = after === null ? others.slice(index).find((c) => c.id !== dragged.id) : undefined;
  const move: RowMove = {
    id: dragged.id,
    ...(after !== null ? { after } : first ? { before: first.id } : {}),
    group: { property: state.group.property.id, from: moveKey(state.group, dragged.column), to: moveKey(state.group, over.column) },
  };
  if (state.sub_group) move.sub_group = { property: state.sub_group.property.id, from: moveKey(state.sub_group, laneOf(dragged)), to: moveKey(state.sub_group, lane) };
  return move;
}

/**
 * Where ⌘/Ctrl+Shift+arrow sends a focused card: up/down one place in its column, left/right to the
 * neighbouring column (`columns`: the columns drawn, in order; by default those holding cards) at
 * the same height or its end. Null at an edge.
 */
export function keyTarget(state: BoardState, card: string, dir: 'up' | 'down' | 'left' | 'right', columns?: readonly string[]): DropOver | null {
  const c = state.cards.find((x) => x.key === card);
  if (!c) return null;
  const lane = laneOf(c);
  const cell = (column: string) => state.cards.filter((x) => x.column === column && laneOf(x) === lane);
  const mine = cell(c.column);
  const at = mine.findIndex((x) => x.key === card);
  const withLane = (o: DropOver): DropOver => (state.sub_group ? { ...o, swimlane: lane } : o);
  if (dir === 'up') return at > 0 ? withLane({ column: c.column, index: at - 1 }) : null;
  if (dir === 'down') return at < mine.length - 1 ? withLane({ column: c.column, index: at + 1 }) : null;
  const order = columns ?? [...new Set(state.cards.map((x) => x.column))];
  const next = order[order.indexOf(c.column) + (dir === 'left' ? -1 : 1)];
  if (next === undefined || order.indexOf(c.column) < 0) return null;
  return withLane({ column: next, index: Math.min(at, cell(next).length) });
}

/** The columns' order after `dragged` is dropped at `over` (its index in the new order). */
export function columnDrop(order: string[], dragged: string, over: number): string[] {
  const rest = order.filter((k) => k !== dragged);
  if (rest.length === order.length) return order;
  const at = Math.max(0, Math.min(over, rest.length));
  return [...rest.slice(0, at), dragged, ...rest.slice(at)];
}

/** The group settings a column drag writes: manual order (`sort: 'manual'`), the columns drawn first, then keys only the old order held. */
export function columnSettings(settings: GroupSettings, order: string[]): GroupSettings {
  const drawn = new Set(order);
  return { ...settings, sort: 'manual', manual: [...order, ...settings.manual.filter((k) => !drawn.has(k))] };
}

/** How long a finger rests on a card before it is picked up (the platform's long press), in ms. */
export const LONG_PRESS_MS = 450;
/** How far a finger may drift while it waits before the press is a swipe, in px. */
export const TOUCH_SLOP_PX = 10;

/**
 * What a finger on a card has become: `drag` once it rested for LONG_PRESS_MS, `scroll` when it
 * travelled more than TOUCH_SLOP_PX before that (the board scrolls under it), else still `wait`.
 */
export function touchPress(elapsedMs: number, travelPx: number): 'wait' | 'scroll' | 'drag' {
  if (elapsedMs >= LONG_PRESS_MS) return 'drag';
  return travelPx > TOUCH_SLOP_PX ? 'scroll' : 'wait';
}
