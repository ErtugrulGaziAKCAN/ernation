import { daysBetween, resizeDate, shiftDate, type DateValue } from '@ernation/shared';
import { messages } from '../../i18n';
import type { DbStore } from '../db-store';

// Dragging on the calendar (Plan 5 Task 13): the date a move or a resize gives, and its write. A
// date is written only through the store's `write` (F3): optimistic, merged on a conflict, counted
// by the leave guard and rolled back with "Tarih değiştirilemedi: {reason}" when refused
// (property_read_only, page_locked, forbidden, page_conflict after its retries).

/** What is dragged: a row, its date as shown (null: an undated row) and the day it was grabbed on. */
export type Drag = { id: string; value: DateValue | null; grabbedDay: string | null };

/**
 * The date a drop on `overDay` gives: an undated row takes that day; an event moves by the days
 * between the day it was grabbed on and `overDay` (a 3-day event grabbed on its second day and
 * dropped on Dec 10 starts Dec 9), its times and zone kept.
 */
export function dropDay(drag: Drag, overDay: string): DateValue {
  if (!drag.value) return { start: overDay, end: null, tz: null };
  const from = drag.grabbedDay ?? drag.value.start.slice(0, 10);
  return shiftDate(drag.value, daysBetween(from, overDay));
}

/** A resize's date: its `edge` on `overDay` (resizeDate). */
export const resizeTo = (value: DateValue, edge: 'start' | 'end', overDay: string): DateValue => resizeDate(value, edge, overDay);

/** Writes `value` into the row's date property through the store, with the calendar's refusal text. */
export function writeDate(store: Pick<DbStore, 'write'>, rowId: string, property: string, value: DateValue): Promise<void> {
  return store.write(rowId, { [property]: value }, { failure: (reason) => messages().database.calendar.dragRefused(reason) });
}
