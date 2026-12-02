import { monthGrid } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { dayAction, eventAction, nextDay, shownDay } from '../src/database/calendar/calendar-keys';

// The calendar grid's keyboard (Plan 5 Task 13): the focused day moves by day, week, week edge,
// month (a week in week mode) or to today; a day's and an event's own keys.

const key = (k: string, more: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
  key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...more,
});

describe('nextDay', () => {
  it('ArrowRight from Saturday goes to Sunday: the next row with a Sunday start, the same row with a Monday start', () => {
    // Saturday Dec 5, 2026 → Sunday Dec 6; with a Sunday start that Sunday opens the next row.
    expect(nextDay('2026-12-05', 'ArrowRight', {}, 'monday')).toBe('2026-12-06');
    const sunday = monthGrid(2026, 12, 'sunday');
    expect(sunday[0]![6]).toBe('2026-12-05');
    expect(sunday[1]![0]).toBe(nextDay('2026-12-05', 'ArrowRight', {}, 'sunday'));
    // Sunday Dec 6 → Monday Dec 7, the first day of the next row with a Monday start.
    const monday = monthGrid(2026, 12, 'monday');
    expect(monday[1]![0]).toBe(nextDay('2026-12-06', 'ArrowRight', {}, 'monday'));
  });

  it('arrows move by a day and a week', () => {
    expect(nextDay('2026-12-01', 'ArrowLeft', {}, 'monday')).toBe('2026-11-30');
    expect(nextDay('2026-12-01', 'ArrowDown', {}, 'monday')).toBe('2026-12-08');
    expect(nextDay('2026-12-01', 'ArrowUp', {}, 'monday')).toBe('2026-11-24');
  });

  it('PageDown goes to the same day next month, clamped to its last day', () => {
    expect(nextDay('2026-12-15', 'PageDown', {}, 'monday')).toBe('2027-01-15');
    expect(nextDay('2027-01-31', 'PageDown', {}, 'monday')).toBe('2027-02-28');
    expect(nextDay('2027-03-31', 'PageUp', {}, 'monday')).toBe('2027-02-28');
    // Week mode: a week.
    expect(nextDay('2026-12-15', 'PageDown', {}, 'monday', { mode: 'week' })).toBe('2026-12-22');
    expect(nextDay('2026-12-15', 'PageUp', {}, 'monday', { mode: 'week' })).toBe('2026-12-08');
  });

  it('Home goes to the week start for sunday start', () => {
    expect(nextDay('2026-12-03', 'Home', {}, 'sunday')).toBe('2026-11-29');
    expect(nextDay('2026-12-03', 'End', {}, 'sunday')).toBe('2026-12-05');
    expect(nextDay('2026-12-03', 'Home', {}, 'monday')).toBe('2026-11-30');
    expect(nextDay('2026-12-03', 'End', {}, 'monday')).toBe('2026-12-06');
  });

  it('t goes to today; other keys and modified keys move nothing', () => {
    expect(nextDay('2026-12-03', 't', {}, 'monday', { today: '2026-12-01' })).toBe('2026-12-01');
    expect(nextDay('2026-12-03', 'x', {}, 'monday')).toBeNull();
    expect(nextDay('2026-12-03', 'ArrowRight', { mod: true }, 'monday')).toBeNull();
    expect(nextDay('2026-12-03', 'ArrowRight', { shift: true }, 'monday')).toBeNull();
  });
});

describe('dayAction and eventAction', () => {
  it("a day's Enter focuses its first event; Shift+Enter or n creates a row there", () => {
    expect(dayAction(key('Enter'))).toBe('first-event');
    expect(dayAction(key('Enter', { shiftKey: true }))).toBe('create');
    expect(dayAction(key('n'))).toBe('create');
    expect(dayAction(key('n', { ctrlKey: true }))).toBeNull();
  });

  it("an event's Enter opens it; ⌘/Ctrl+Shift+arrows move it; Shift+→/← extend or shrink its end (never Alt+Shift, Windows' layout switch, P5-R83 M5); ↑/↓ step through the day; Esc leaves", () => {
    expect(eventAction(key('Enter'), 'mac')).toEqual({ kind: 'open' });
    expect(eventAction(key('ArrowRight', { metaKey: true, shiftKey: true }), 'mac')).toEqual({ kind: 'move', days: 1 });
    expect(eventAction(key('ArrowUp', { metaKey: true, shiftKey: true }), 'mac')).toEqual({ kind: 'move', days: -7 });
    expect(eventAction(key('ArrowDown', { ctrlKey: true, shiftKey: true }), 'other')).toEqual({ kind: 'move', days: 7 });
    expect(eventAction(key('ArrowLeft', { ctrlKey: true, shiftKey: true }), 'other')).toEqual({ kind: 'move', days: -1 });
    // The other platform's modifier does nothing.
    expect(eventAction(key('ArrowRight', { ctrlKey: true, shiftKey: true }), 'mac')).toBeNull();
    expect(eventAction(key('ArrowRight', { shiftKey: true }), 'other')).toEqual({ kind: 'extend', days: 1 });
    expect(eventAction(key('ArrowLeft', { shiftKey: true }), 'mac')).toEqual({ kind: 'extend', days: -1 });
    expect(eventAction(key('ArrowRight', { altKey: true, shiftKey: true }), 'other')).toBeNull();
    expect(eventAction(key('ArrowLeft', { altKey: true, shiftKey: true }), 'mac')).toBeNull();
    expect(eventAction(key('ArrowUp', { shiftKey: true }), 'other')).toBeNull();
    // ⌘⌥←/→ switch the browser's tabs on a Mac (review M11): no calendar key.
    expect(eventAction(key('ArrowRight', { metaKey: true, altKey: true }), 'mac')).toBeNull();
    expect(eventAction(key('ArrowRight', { ctrlKey: true, altKey: true }), 'other')).toBeNull();
    expect(eventAction(key('ArrowDown'), 'mac')).toEqual({ kind: 'step', by: 1 });
    expect(eventAction(key('ArrowUp'), 'other')).toEqual({ kind: 'step', by: -1 });
    expect(eventAction(key('Escape'), 'mac')).toEqual({ kind: 'leave' });
    expect(eventAction(key('ArrowRight'), 'mac')).toBeNull();
  });
});

describe('shownDay (weekends hidden, review M1)', () => {
  // December 2026: Saturday the 5th, Sunday the 6th.
  it('End with a Monday start lands on Friday, not on next Monday', () => {
    const end = nextDay('2026-12-02', 'End', {}, 'monday')!;
    expect(end).toBe('2026-12-06');
    expect(shownDay(end, '2026-12-02', 'End', false)).toBe('2026-12-04');
  });

  it('Home with a Sunday start lands on Monday, not on the previous Friday', () => {
    const home = nextDay('2026-12-02', 'Home', {}, 'sunday')!;
    expect(home).toBe('2026-11-29');
    expect(shownDay(home, '2026-12-02', 'Home', false)).toBe('2026-11-30');
  });

  it('arrows skip the weekend the way they go; a page key stays in its month', () => {
    expect(shownDay('2026-12-05', '2026-12-04', 'ArrowRight', false)).toBe('2026-12-07');
    expect(shownDay('2026-12-06', '2026-12-07', 'ArrowLeft', false)).toBe('2026-12-04');
    // PageDown from Feb 6 2027 (Saturday) clamps into March 6 (Saturday): back to Friday the 5th.
    expect(shownDay('2027-03-06', '2027-02-06', 'PageDown', false)).toBe('2027-03-05');
    // A month whose 1st is a Saturday (May 2027): forward to Monday the 3rd, still May.
    expect(shownDay('2027-05-01', '2027-04-01', 'PageDown', false)).toBe('2027-05-03');
    expect(shownDay('2026-12-05', '2026-12-04', 'ArrowRight', true)).toBe('2026-12-05');
  });
});
