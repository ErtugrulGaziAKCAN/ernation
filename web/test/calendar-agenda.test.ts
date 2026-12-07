import { describe, expect, it } from 'vitest';
import { agendaDays } from '../src/database/calendar/agenda-days';
import type { CalEvent } from '../src/database/calendar/MonthGrid';

// The phone calendar's agenda (mobile web plan Task 3.4): the days of the shown month that hold an
// event, plus today, in order.

const ev = (id: string, start: string, end = start, time: string | null = null): CalEvent => ({
  id,
  title: id,
  icon: null,
  value: null,
  start,
  end,
  time,
  dateText: start,
  color: 'gray',
  editable: false,
});
const DEC = { start: '2026-12-01', end: '2026-12-31' };

describe('agendaDays', () => {
  it('only days with events and today are listed', () => {
    const days = agendaDays([ev('a', '2026-12-20'), ev('b', '2026-12-03')], DEC, '2026-12-07');
    expect(days.map((d) => d.day)).toEqual(['2026-12-03', '2026-12-07', '2026-12-20']);
    expect(days[1]!.events).toEqual([]);
    // Today with an event is listed once.
    expect(agendaDays([ev('a', '2026-12-07')], DEC, '2026-12-07').map((d) => d.day)).toEqual(['2026-12-07']);
  });

  it('a three-day event is listed on each day', () => {
    const days = agendaDays([ev('trip', '2026-12-10', '2026-12-12')], DEC, '2026-11-01');
    expect(days.map((d) => d.day)).toEqual(['2026-12-10', '2026-12-11', '2026-12-12']);
    expect(days.every((d) => d.events[0]!.id === 'trip')).toBe(true);
  });

  it('days outside the window are left out', () => {
    const days = agendaDays([ev('before', '2026-11-30'), ev('after', '2027-01-02'), ev('span', '2026-11-29', '2026-12-02')], DEC, '2026-12-15');
    expect(days.map((d) => d.day)).toEqual(['2026-12-01', '2026-12-02', '2026-12-15']);
    expect(days[0]!.events.map((e) => e.id)).toEqual(['span']);
  });

  it('orders a day by time, those without one last', () => {
    const days = agendaDays([ev('c', '2026-12-05'), ev('b', '2026-12-05', '2026-12-05', '14:00'), ev('a', '2026-12-05', '2026-12-05', '09:30')], DEC, '2026-11-01');
    expect(days[0]!.events.map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });
});
