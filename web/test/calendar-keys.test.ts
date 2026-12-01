import { monthGrid } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { dayAction, eventAction, nextDay } from '../src/database/calendar/calendar-keys';

// The calendar grid's keyboard (Plan 5 Task 13): the focused day moves by day, week, week edge,
// month (a week in week mode) or to today; a day's and an event's own keys.

const key = (k: string, more: Partial<{ metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
  key: k, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...more,
});

describe('nextDay', () => {
  it('ArrowRight from Saturday goes to Sunday of the next row (monday start)', () => {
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

  it("an event's Enter opens it; ⌘/Ctrl+Shift+arrows move it; ⌘/Ctrl+Alt+→/← extend or shrink its end; Esc leaves", () => {
    expect(eventAction(key('Enter'), 'mac')).toEqual({ kind: 'open' });
    expect(eventAction(key('ArrowRight', { metaKey: true, shiftKey: true }), 'mac')).toEqual({ kind: 'move', days: 1 });
    expect(eventAction(key('ArrowUp', { metaKey: true, shiftKey: true }), 'mac')).toEqual({ kind: 'move', days: -7 });
    expect(eventAction(key('ArrowDown', { ctrlKey: true, shiftKey: true }), 'other')).toEqual({ kind: 'move', days: 7 });
    expect(eventAction(key('ArrowLeft', { ctrlKey: true, shiftKey: true }), 'other')).toEqual({ kind: 'move', days: -1 });
    // The other platform's modifier does nothing.
    expect(eventAction(key('ArrowRight', { ctrlKey: true, shiftKey: true }), 'mac')).toBeNull();
    expect(eventAction(key('ArrowRight', { ctrlKey: true, altKey: true }), 'other')).toEqual({ kind: 'extend', days: 1 });
    expect(eventAction(key('ArrowLeft', { metaKey: true, altKey: true }), 'mac')).toEqual({ kind: 'extend', days: -1 });
    expect(eventAction(key('Escape'), 'mac')).toEqual({ kind: 'leave' });
    expect(eventAction(key('ArrowRight'), 'mac')).toBeNull();
  });
});
