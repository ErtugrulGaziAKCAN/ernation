import { addDays } from '@ernation/shared';
import type { CalEvent } from './MonthGrid';

// The calendar on a phone (mobile web plan Task 3.4): instead of a month grid, a list of the days
// of the shown month that have events (and today), each with its events.

/** One day of the agenda. */
export type AgendaDay = { day: string; events: CalEvent[] };

/** Timed events first by time, then those without one; a title and an id settle ties. */
function byTime(a: CalEvent, b: CalEvent): number {
  if (a.time !== b.time) return a.time === null ? 1 : b.time === null ? -1 : a.time < b.time ? -1 : 1;
  return a.title.localeCompare(b.title) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * The days of `window` (ISO days, both ends included) that hold an event, plus `today` when it lies
 * in the window, in order. An event of several days is listed on each of its days inside the window.
 */
export function agendaDays(events: readonly CalEvent[], window: { start: string; end: string }, today: string): AgendaDay[] {
  const byDay = new Map<string, CalEvent[]>();
  for (const ev of events) {
    const from = ev.start < window.start ? window.start : ev.start;
    const to = ev.end < ev.start ? ev.start : ev.end > window.end ? window.end : ev.end;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const list = byDay.get(d);
      if (list) list.push(ev);
      else byDay.set(d, [ev]);
    }
  }
  if (today >= window.start && today <= window.end && !byDay.has(today)) byDay.set(today, []);
  return [...byDay.keys()]
    .sort()
    .map((day) => ({ day, events: byDay.get(day)!.sort(byTime) }));
}
