import { describe, expect, it } from 'vitest';
import { calendarWindow, dayOf, monthGrid, placeEvents, resizeDate, shiftDate, timeOf, weekDays } from '../src/views/calendar';

// The calendar's pure model (Plan 5 Task 13): month and week grids, event lanes, date moves and
// the calendar day of a date value (F26: only tz-bearing date-times convert).

describe('monthGrid', () => {
  it('monthGrid(2026, 12, monday) starts on 2026-11-30 and ends on 2027-01-10', () => {
    const g = monthGrid(2026, 12, 'monday');
    expect(g).toHaveLength(6);
    for (const week of g) expect(week).toHaveLength(7);
    expect(g[0]![0]).toBe('2026-11-30');
    expect(g[5]![6]).toBe('2027-01-10');
    expect(g[0]![1]).toBe('2026-12-01');
  });

  it('monthGrid(2026, 12, sunday) starts on 2026-11-29', () => {
    const g = monthGrid(2026, 12, 'sunday');
    expect(g[0]![0]).toBe('2026-11-29');
    expect(g[5]![6]).toBe('2027-01-09');
  });
});

describe('weekDays', () => {
  it("weekDays('2026-12-03', 'sunday') = Nov 29 … Dec 5", () => {
    expect(weekDays('2026-12-03', 'sunday')).toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
    expect(weekDays('2026-12-03', 'monday')[0]).toBe('2026-11-30');
  });
});

describe('placeEvents', () => {
  const week = monthGrid(2026, 12, 'monday')[0]!; // Nov 30 … Dec 6

  it('placeEvents puts a 3-day event in lane 0 and a same-day event in lane 1', () => {
    const { bars, more } = placeEvents(
      [
        { id: 'b', start: '2026-12-02', end: '2026-12-02' },
        { id: 'a', start: '2026-12-01', end: '2026-12-03' },
      ],
      week,
      3,
    );
    expect(bars).toEqual([
      { id: 'a', col: 1, span: 3, lane: 0, cutStart: false, cutEnd: false },
      { id: 'b', col: 2, span: 1, lane: 1, cutStart: false, cutEnd: false },
    ]);
    expect(more).toEqual({});
  });

  it('a 4th overlapping event with maxLanes 3 counts in more for each day it covers', () => {
    const { bars, more } = placeEvents(
      [
        { id: 'a', start: '2026-12-01', end: '2026-12-04' },
        { id: 'b', start: '2026-12-01', end: '2026-12-03' },
        { id: 'c', start: '2026-12-02', end: '2026-12-03' },
        { id: 'd', start: '2026-12-02', end: '2026-12-03' },
      ],
      week,
      3,
    );
    expect(bars.map((b) => [b.id, b.lane])).toEqual([
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]);
    expect(more).toEqual({ '2026-12-02': 1, '2026-12-03': 1 });
  });

  it('an event crossing the week edge is cut with cutEnd and continues next row with cutStart', () => {
    const grid = monthGrid(2026, 12, 'monday');
    const ev = [{ id: 'x', start: '2026-12-05', end: '2026-12-08' }];
    expect(placeEvents(ev, grid[0]!, 3).bars).toEqual([{ id: 'x', col: 5, span: 2, lane: 0, cutStart: false, cutEnd: true }]);
    expect(placeEvents(ev, grid[1]!, 3).bars).toEqual([{ id: 'x', col: 0, span: 2, lane: 0, cutStart: true, cutEnd: false }]);
  });

  it('days without weekends: an event on a hidden day only is left out, one across them is drawn on the shown days', () => {
    const weekdays = weekDays('2026-12-03', 'monday').slice(0, 5);
    const { bars } = placeEvents(
      [
        { id: 'sat', start: '2026-12-05', end: '2026-12-05' },
        { id: 'fri-mon', start: '2026-12-04', end: '2026-12-07' },
      ],
      weekdays,
      3,
    );
    expect(bars).toEqual([{ id: 'fri-mon', col: 4, span: 1, lane: 0, cutStart: false, cutEnd: true }]);
  });
});

describe('shiftDate and resizeDate', () => {
  it('shiftDate moves a range and keeps its 14:00 time and tz', () => {
    expect(shiftDate({ start: '2026-12-03T14:00', end: '2026-12-05T14:00', tz: 'Europe/Istanbul' }, 7)).toEqual({
      start: '2026-12-10T14:00',
      end: '2026-12-12T14:00',
      tz: 'Europe/Istanbul',
    });
    expect(shiftDate({ start: '2026-12-31', end: null, tz: null }, 1)).toEqual({ start: '2027-01-01', end: null, tz: null });
  });

  it('resizeDate end before start clamps to one day', () => {
    expect(resizeDate({ start: '2026-12-05', end: '2026-12-07', tz: null }, 'end', '2026-12-02')).toEqual({ start: '2026-12-05', end: '2026-12-05', tz: null });
    expect(resizeDate({ start: '2026-12-05', end: '2026-12-07', tz: null }, 'start', '2026-12-09')).toEqual({ start: '2026-12-07', end: '2026-12-07', tz: null });
  });

  it('resizeDate makes a single day a range and keeps the time of day', () => {
    expect(resizeDate({ start: '2026-12-03', end: null, tz: null }, 'end', '2026-12-05')).toEqual({ start: '2026-12-03', end: '2026-12-05', tz: null });
    expect(resizeDate({ start: '2026-12-03T09:30', end: '2026-12-03T11:00', tz: 'Europe/Istanbul' }, 'start', '2026-12-01')).toEqual({
      start: '2026-12-01T09:30',
      end: '2026-12-03T11:00',
      tz: 'Europe/Istanbul',
    });
    // Dragged onto its own end day with a later start time: the start takes the end's time.
    expect(resizeDate({ start: '2026-12-01T15:00', end: '2026-12-03T11:00', tz: 'UTC' }, 'start', '2026-12-03')).toEqual({
      start: '2026-12-03T11:00',
      end: '2026-12-03T11:00',
      tz: 'UTC',
    });
  });
});

describe('dayOf', () => {
  // P5-R75 ("as written") replaces the brief's "dayOf of 2026-11-30T22:30 UTC in Europe/Istanbul is 2026-12-01".
  it('dayOf of 2026-11-30T22:30 UTC in Europe/Istanbul is 2026-11-30, as written (P5-R75)', () => {
    expect(dayOf({ start: '2026-11-30T22:30', end: null, tz: 'UTC' }, 'Europe/Istanbul')).toEqual({ start: '2026-11-30', end: '2026-11-30' });
    expect(dayOf({ start: '2026-11-30T22:30', end: null, tz: 'America/New_York' }, 'Asia/Tokyo')).toEqual({ start: '2026-11-30', end: '2026-11-30' });
  });

  it('dayOf of a tz-less 2026-11-30T22:30 stays 2026-11-30 in any tz', () => {
    for (const tz of ['Europe/Istanbul', 'Asia/Tokyo', 'America/Los_Angeles', 'UTC']) {
      expect(dayOf({ start: '2026-11-30T22:30', end: null, tz: null }, tz)).toEqual({ start: '2026-11-30', end: '2026-11-30' });
    }
  });

  it('a range spans its days; an end before its start is the start day', () => {
    expect(dayOf({ start: '2026-12-01', end: '2026-12-03', tz: null }, 'UTC')).toEqual({ start: '2026-12-01', end: '2026-12-03' });
    expect(dayOf({ start: '2026-12-03', end: '2026-12-01', tz: null }, 'UTC')).toEqual({ start: '2026-12-03', end: '2026-12-03' });
  });
});

describe('timeOf and calendarWindow', () => {
  it('a time is read as written, with or without a zone (P5-R75); a date has none', () => {
    expect(timeOf({ start: '2026-11-30T22:30', end: null, tz: 'UTC' }, 'Europe/Istanbul')).toBe('22:30');
    expect(timeOf({ start: '2026-11-30T22:30', end: null, tz: null }, 'Asia/Tokyo')).toBe('22:30');
    expect(timeOf({ start: '2026-11-30', end: null, tz: null }, 'UTC')).toBeNull();
  });

  it("a month window is the grid's six weeks, a week window its seven days", () => {
    expect(calendarWindow('month', '2026-12-17', 'monday')).toEqual({ from: '2026-11-30', to: '2027-01-10' });
    expect(calendarWindow('week', '2026-12-17', 'sunday')).toEqual({ from: '2026-12-13', to: '2026-12-19' });
  });
});
