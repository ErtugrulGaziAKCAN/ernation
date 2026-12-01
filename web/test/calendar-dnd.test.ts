import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dayOf, type DateValue, type Schema } from '@ernation/shared';
import { ApiError, type DatabaseInfo, type DbRow, type QueryBody, type QueryResult } from '../src/api';
import { dropDay, resizeTo, writeDate } from '../src/database/calendar/calendar-dnd';
import { createDbStore, type DbDeps } from '../src/database/db-store';
import { setLocale } from '../src/i18n';
import { memoryStorage } from './memory-storage';

// Dragging on the calendar (Plan 5 Task 13): a move keeps where the event was grabbed, an undated
// row takes the day it is dropped on, an edge makes a range; the date is written through the
// store's own write (its merge, its rollback and its leave guard, F3), never a raw PATCH.

const day = (start: string, end: string | null = null): DateValue => ({ start, end, tz: null });

describe('dropDay and resizeTo', () => {
  it('dropping a 3-day event grabbed on its second day keeps the offset', () => {
    expect(dropDay({ id: 'r', value: day('2026-12-02', '2026-12-04'), grabbedDay: '2026-12-03' }, '2026-12-10')).toEqual(day('2026-12-09', '2026-12-11'));
    // Its time and zone come along.
    expect(dropDay({ id: 'r', value: { start: '2026-12-02T09:00', end: '2026-12-02T10:30', tz: 'Europe/Istanbul' }, grabbedDay: '2026-12-02' }, '2026-12-01')).toEqual({
      start: '2026-12-01T09:00',
      end: '2026-12-01T10:30',
      tz: 'Europe/Istanbul',
    });
  });

  it('a New York event dragged across a DST change lands on the dropped day (P5-R75)', () => {
    // 16:30 in New York on Mar 1, 2026; the US moves to summer time on Mar 8. Read as written, it
    // sits on Mar 1 for an Istanbul reader too, and a drop on Mar 16 keeps its 16:30 there.
    const v: DateValue = { start: '2026-03-01T16:30', end: null, tz: 'America/New_York' };
    const grabbed = dayOf(v, 'Europe/Istanbul').start;
    expect(grabbed).toBe('2026-03-01');
    const moved = dropDay({ id: 'r', value: v, grabbedDay: grabbed }, '2026-03-16');
    expect(moved).toEqual({ start: '2026-03-16T16:30', end: null, tz: 'America/New_York' });
    expect(dayOf(moved, 'Europe/Istanbul')).toEqual({ start: '2026-03-16', end: '2026-03-16' });
  });

  it('dropping a no-date row sets a single day', () => {
    expect(dropDay({ id: 'r', value: null, grabbedDay: null }, '2026-12-20')).toEqual(day('2026-12-20'));
  });

  it('resize end over three days makes a range', () => {
    expect(resizeTo(day('2026-12-03'), 'end', '2026-12-05')).toEqual(day('2026-12-03', '2026-12-05'));
    expect(resizeTo(day('2026-12-03', '2026-12-05'), 'start', '2026-12-01')).toEqual(day('2026-12-01', '2026-12-05'));
  });
});

const DB = '11111111-1111-4111-8111-111111111111';
const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'when', name: 'Tarih', type: 'date', config: { date_format: 'full', time_format: '24' } },
  ],
  sub_items: null,
} as Schema;
const info = (): DatabaseInfo => ({
  id: DB, title: 'Görevler', icon: null, level: 'full', locked: false, schema: SCHEMA, version: 1, schema_version: 1,
  views: [{ id: 'k1', name: 'Takvim', type: 'calendar', calendar: { date_property: 'when', mode: 'month', show_weekends: true } }] as never,
});
const row = (id: string, values: Record<string, unknown>): DbRow => ({
  id, title: id, icon: null, level: 'full', position: 'a0', parent_item: null, unique_id: null,
  created_at: 1, created_by: 'u1', edited_at: 1, edited_by: 'u1', props_edited_at: 100, locked: false, values,
});
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  setLocale('tr');
});
afterEach(() => vi.useRealTimers());

describe('writeDate', () => {
  it('a drop writes through store.write and rolls back on page_locked', async () => {
    const reports: string[] = [];
    let refuse!: (e: unknown) => void;
    const write = vi.fn(() => new Promise<DbRow>((_resolve, reject) => (refuse = reject)));
    const deps: DbDeps = {
      query: vi.fn(async (body: QueryBody): Promise<QueryResult> => (body.no_date ? { version: 1, total: 0, rows: [], next_cursor: null } : { version: 1, total: 1, rows: [row('r1', { when: day('2026-12-03') })], next_cursor: null })),
      database: vi.fn(async () => info()),
      connect: vi.fn(() => () => {}),
      now: () => 5000,
      write,
      report: (text) => void reports.push(text),
      storage: memoryStorage(),
    };
    const store = createDbStore(DB, deps, { viewId: 'k1' });
    store.start();
    await flush();
    expect(store.getState().rows[0]!.values.when).toEqual(day('2026-12-03'));

    const done = writeDate(store, 'r1', 'when', day('2026-12-10'));
    // Optimistic: the event shows on its new day at once, and the write counts for the leave guard.
    expect(store.getState().rows[0]!.values.when).toEqual(day('2026-12-10'));
    expect(store.pendingWrites()).toBe(1);
    expect(write).toHaveBeenCalledWith('r1', { when: day('2026-12-10') }, 100);
    refuse(new ApiError(423, 'locked', 'page_locked'));
    await done;
    // Refused: back on its day, with the reason.
    expect(store.getState().rows[0]!.values.when).toEqual(day('2026-12-03'));
    expect(store.pendingWrites()).toBe(0);
    expect(reports).toEqual(['Tarih değiştirilemedi: Sayfa kilitli; önce kilidi açın.']);
    store.stop();
  });
});
