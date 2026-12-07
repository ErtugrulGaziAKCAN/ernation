import {
  addDays,
  calendarColorProperty,
  calendarWindow,
  formatDateValue,
  dayOf,
  daysBetween,
  isDateLike,
  monthGrid,
  parseDateValue,
  resizeDate,
  shiftDate,
  timeOf,
  todayKey,
  weekDays,
  zonedValue,
  type DateValue,
  type FullView,
  type OptionColor,
  type PropertyDef,
  type Schema,
} from '@ernation/shared';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { currentPlatform } from '../../editor/shortcuts';
import { useLocale, useT } from '../../i18n';
import { currentUser } from '../../me';
import { claim } from '../../ui/layers';
import { useIsPhone } from '../../ui/viewport';
import { Popover } from '../../ui/Popover';
import { formulaTypesOf, type DbState, type DbStore, type ListRow } from '../db-store';
import { setDrawnOrder } from '../peek/peek-nav';
import { useRowActions, type RowRef } from '../RowActions';
import type { CellCtx } from '../cells';
import { Agenda } from './Agenda';
import { agendaDays } from './agenda-days';
import { dropDay, writeDate, type Drag } from './calendar-dnd';
import { dayAction, eventAction, modsOf, nextDay, shownDay } from './calendar-keys';
import { MonthGrid, type BarHandlers, type CalEvent } from './MonthGrid';
import { NoDateList } from './NoDateList';
import { WeekGrid } from './WeekGrid';
import './calendar.css';

// The calendar view (Plan 5 Task 13, parity "Takvim"): the rows of a database by one date-like
// property (a date, a created or edited time, a formula with a date result) on a month grid of six
// weeks or a week of seven days, in the reader's zone and week start (Tercihler, P5-R7). One query
// covers the days shown (db-store `setCalendarWindow`: `range`, on the reader's masked rows, F5);
// "Tarihsiz" lists the rows with no date (`no_date`). With a writable date property and
// `edit_content`, events are dragged to another day, resized by their edges, and "+" on a day (or
// Shift+Enter, `n`) adds a row dated that day; every date is written through the store (F3). The
// grid is one `role="grid"` with one focusable day (calendar-keys.ts). A right click on an event or
// an undated row, or ContextMenu / Shift+F10 on a focused event, opens the row's menu: "Çoğalt" and
// "Sil" (RowActions.tsx, P5-R83 I3), as the reader's rights allow.

const CONTENT = new Set(['edit_content', 'edit', 'full']);
/** Pointer travel before a press becomes a drag. */
const DRAG_PX = 4;

/** The date a row shows under `prop`, as the calendar reads it (null: no date); a created or edited time is the instant in the viewer's zone `tz`. */
export function dateOf(prop: PropertyDef, row: ListRow, tz: string): DateValue | null {
  switch (prop.type) {
    case 'date':
      return parseDateValue(row.values[prop.id]);
    case 'created_time':
      return zonedValue(row.created_at, tz);
    case 'last_edited_time':
      return zonedValue(row.edited_at, tz);
    case 'formula': {
      const c = row.values[prop.id] as { t?: string; v?: unknown } | undefined;
      return c?.t === 'date' ? parseDateValue(c.v) : null;
    }
    default:
      return null;
  }
}

/** The colour of a row's first select or status among the shown properties, else grey. */
function colorOf(row: ListRow, colorProp: PropertyDef | undefined): OptionColor | 'gray' {
  if (!colorProp || (colorProp.type !== 'select' && colorProp.type !== 'status')) return 'gray';
  const id = row.values[colorProp.id];
  return colorProp.config.options.find((o) => o.id === id)?.color ?? 'gray';
}

const isWeekend = (day: string) => {
  const d = new Date(`${day}T00:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
};

/** "Tarih alanı ekle" and the view's date property choice, for the empty prompt and the Layout menu. */
export function dateLikeProperties(dbId: string, schema: Schema): PropertyDef[] {
  const types = formulaTypesOf(dbId, schema);
  return schema.properties.filter((p) => isDateLike(p, types));
}

export function CalendarView(props: {
  store: DbStore;
  state: DbState;
  schema: Schema;
  ctx: CellCtx;
  /** `edit` on an unlocked database: view settings. */
  canEditView: boolean;
  /** `edit_content` and a live database: new rows, and dates for rows the reader may edit. */
  canAddRows: boolean;
  /** A live database (not in the trash): a row the reader may edit can be moved (its own level, review M10). */
  writable: boolean;
  onOpenRow(rowId: string): void;
  /** "Tarih alanı ekle" (`edit`): adds a date property and shows the calendar by it. */
  onAddDateProperty?: () => void;
  onPatch(patch: Partial<FullView>): void;
}) {
  const m = useT();
  const locale = useLocale();
  const mc = m.database.calendar;
  const { store, state, schema } = props;
  const view = state.view!;
  const tz = props.ctx.tz;
  const weekStart = currentUser()?.prefs?.week_start ?? 'monday';
  // "Today" moves on at midnight while the calendar stays open (review M13).
  const [today, setToday] = useState(() => todayKey(Date.now(), tz));
  useEffect(() => {
    const t = setInterval(() => setToday(todayKey(Date.now(), tz)), 60_000);
    return () => clearInterval(t);
  }, [tz]);
  const prop = schema.properties.find((p) => p.id === view.calendar.date_property && isDateLike(p, formulaTypesOf(store.dbId, schema)));
  const dateWritable = prop?.type === 'date';
  const canCreate = props.canAddRows && dateWritable;

  // The view's default mode; the header's Ay/Hafta switches it for this reader until the view's changes.
  const phone = useIsPhone();
  const [chosenMode, setMode] = useState<'month' | 'week'>(view.calendar.mode);
  useEffect(() => setMode(view.calendar.mode), [view.id, view.calendar.mode]);
  // A phone lists the days of one month (an agenda): there is no week.
  const mode = phone ? 'month' : chosenMode;
  const [anchor, setAnchor] = useState(today);
  const [focusDay, setFocusDay] = useState(today);
  const [noDateOpen, setNoDateOpen] = useState(false);
  const [more, setMore] = useState<{ day: string; anchor: HTMLElement } | null>(null);
  const [drop, setDrop] = useState<ReadonlySet<string>>(new Set());
  /** What the polite live region says: a move's or a resize's result (I3). */
  const [said, setSaid] = useState('');
  const gridRef = useRef<HTMLDivElement>(null);
  /** What to focus once the grid has drawn: the focused day, or an event. */
  const pendingFocus = useRef<'day' | { event: string } | { listed: string } | null>(null);

  const shownWindow = calendarWindow(mode, anchor, weekStart);
  useEffect(() => {
    if (prop) store.setCalendarWindow(shownWindow);
  }, [store, prop, shownWindow.from, shownWindow.to]);

  const [year, month] = anchor.split('-').map(Number) as [number, number];
  const weeks = mode === 'month' ? monthGrid(year, month, weekStart) : [weekDays(anchor, weekStart)];
  const shownDays = (days: string[]) => (view.calendar.show_weekends ? days : days.filter((d) => !isWeekend(d)));
  const allDays = new Set(weeks.flat());

  // The store's window reads only this property besides the date (review M14).
  const colorProp = useMemo(() => calendarColorProperty(schema, view), [schema, view]);
  const dateText = useMemo(() => {
    const ctx = { locale, tz, now: 0 };
    const cfg = prop?.type === 'date' ? prop.config : ({ date_format: 'full', time_format: '24' } as const);
    return (v: DateValue) => formatDateValue(v, cfg, ctx);
  }, [locale, tz, prop]);
  // Every row the view's two queries hold, once: a row moved into or out of the window by a write
  // in flight is drawn where its value now puts it.
  const { events, undated, undatedTotal } = useMemo(() => {
    const seen = new Set<string>();
    const rows: ListRow[] = [];
    for (const r of [...(state.rows as ListRow[]), ...(state.noDate?.rows ?? [])]) {
      if (r.context || seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push(r);
    }
    const events: CalEvent[] = [];
    const undated: CalEvent[] = [];
    for (const r of rows) {
      const value = prop ? dateOf(prop, r, tz) : null;
      // The row's own level decides (review M10): `view` on the database, `edit_content` on the row.
      const editable = props.writable && dateWritable && CONTENT.has(r.level) && !r.locked;
      const base = { id: r.id, title: r.title, icon: r.icon, color: colorOf(r, colorProp), editable };
      if (!value) {
        undated.push({ ...base, value: null, start: '', end: '', time: null, dateText: '' });
        continue;
      }
      const days = dayOf(value, tz);
      if (!days.start) continue;
      events.push({ ...base, value: dateWritable ? value : null, start: days.start, end: days.end, time: timeOf(value, tz), dateText: dateText(value) });
    }
    const loaded = state.noDate ? state.noDate.rows.length : 0;
    return { events, undated, undatedTotal: undated.length + Math.max(0, (state.noDate?.total ?? 0) - loaded) };
  }, [state.rows, state.noDate, prop, tz, props.writable, dateWritable, colorProp, dateText]);

  // A peek walks the rows as the grid reads them: day by day (a longer event first, as its lanes),
  // then "Tarihsiz" (review M4).
  useEffect(() => {
    const length = (e: CalEvent) => daysBetween(e.start, e.end < e.start ? e.start : e.end);
    const dated = [...events].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0) || length(b) - length(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    setDrawnOrder(store, [...dated.map((e) => e.id), ...undated.map((e) => e.id)]);
  }, [store, events, undated]);
  useEffect(() => () => setDrawnOrder(store, null), [store]);

  // Each shown day's events, counting only the window's days (a 10-year range costs its 42, review M4).
  const counts = useMemo(() => {
    const out = new Map<string, number>();
    for (const ev of events) {
      const from = ev.start < shownWindow.from ? shownWindow.from : ev.start;
      const to = ev.end > shownWindow.to ? shownWindow.to : ev.end;
      for (let d = from; d <= to; d = addDays(d, 1)) out.set(d, (out.get(d) ?? 0) + 1);
    }
    return out;
  }, [events, shownWindow.from, shownWindow.to]);

  /** Writes a moved or resized date and says where it went (I3). */
  const moveTo = (ev: CalEvent, next: DateValue) => {
    if (!prop) return;
    setSaid(mc.moved(ev.title || m.untitled, dateText(next)));
    void writeDate(store, ev.id, prop.id, next);
  };

  // Focus follows the keyboard once the new grid is drawn.
  useLayoutEffect(() => {
    const want = pendingFocus.current;
    if (!want || !gridRef.current) return;
    pendingFocus.current = null;
    if (typeof want === 'object' && 'listed' in want) {
      // A move inside "+{n} daha": the moved event when the day still holds it, else the popover itself (re-review N6).
      const list = document.querySelector<HTMLElement>('[data-cal-list]');
      const item = list?.querySelector<HTMLElement>(`[data-cal-event][data-row="${CSS.escape(want.listed)}"]`);
      (item ?? list?.closest<HTMLElement>('[data-layer]'))?.focus();
      return;
    }
    const el =
      want === 'day'
        ? gridRef.current.querySelector<HTMLElement>(`[data-cal-focus="${focusDay}"]`)
        : gridRef.current.querySelector<HTMLElement>(`[data-cal-event][data-row="${CSS.escape(want.event)}"]`);
    el?.focus();
  });

  /** Focuses `day` (a shown one, `shownDay`), showing the month or week holding it when the grid does not (`turn`: always, a PageUp/PageDown or `t`). */
  const goTo = (day: string, from: string, key: string) => {
    const d = shownDay(day, from, key, view.calendar.show_weekends);
    const turn = ['PageUp', 'PageDown', 't', 'T'].includes(key);
    if (turn || !allDays.has(d)) setAnchor(d);
    setFocusDay(d);
    pendingFocus.current = 'day';
  };

  const navigate = (dir: -1 | 1) => {
    const next = mode === 'month' ? `${addMonthsKey(anchor, dir)}` : addDays(anchor, 7 * dir);
    setAnchor(next);
    setFocusDay(next);
  };
  const goToday = () => {
    setAnchor(today);
    setFocusDay(today);
  };

  const create = async (day: string) => {
    if (!canCreate || !prop) return;
    const row = await store.addRow(undefined, { values: { [prop.id]: { start: day, end: null, tz: null } } });
    if (row) props.onOpenRow(row.id);
  };

  // ---- dragging (pointer: a press opens, a drag moves or resizes) ----
  type Live = { kind: 'move' | 'start' | 'end'; ev: CalEvent; grabbed: string | null; over: string | null; moved: boolean; x0: number; y0: number };
  const live = useRef<Live | null>(null);
  const dragged = useRef(false);
  const dayAt = (x: number, y: number): string | null => {
    for (const cell of gridRef.current?.querySelectorAll<HTMLElement>('[data-cal-day]') ?? []) {
      const r = cell.getBoundingClientRect();
      if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return cell.dataset.calDay!;
    }
    return null;
  };
  /** The date a drag gives its event over `over`. */
  const dropped = (d: Live, over: string): DateValue | null => {
    if (d.kind === 'move') return dropDay({ id: d.ev.id, value: d.ev.value, grabbedDay: d.grabbed } satisfies Drag, over);
    if (!d.ev.value) return null;
    return resizeBy(d.ev.value, d.kind, daysBetween(d.kind === 'start' ? d.ev.start : d.ev.end, over));
  };
  const rowMenu = useRowActions(store, { writable: props.writable, canAddRows: props.canAddRows });
  /** The row of an event (dated or not) as its menu needs it. */
  const refOf = (id: string): RowRef | null => {
    const r = state.rows.find((x) => x.id === id) ?? state.noDate?.rows.find((x) => x.id === id);
    return r ? { id: r.id, title: r.title, level: r.level, locked: r.locked } : null;
  };
  const bar: BarHandlers = {
    onContextMenu(e, ev) {
      const r = refOf(ev.id);
      if (r) rowMenu.onContextMenu(e, r);
    },
    onPointerDown(e, ev, kind) {
      dragged.current = false;
      if (e.button !== 0 || !ev.editable) return;
      e.stopPropagation();
      const target = (e.currentTarget.closest('[data-cal-event], [data-testid="cal-no-date-row"]') ?? e.currentTarget) as HTMLElement;
      try {
        target.setPointerCapture(e.pointerId);
      } catch {
        // No capture (an old engine): moves still reach the bar while the pointer is over it.
      }
      live.current = { kind, ev, grabbed: dayAt(e.clientX, e.clientY), over: null, moved: false, x0: e.clientX, y0: e.clientY };
    },
    onPointerMove(e) {
      const d = live.current;
      if (!d) return;
      if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < DRAG_PX) return;
      d.moved = true;
      const over = dayAt(e.clientX, e.clientY);
      if (over === d.over) return;
      d.over = over;
      const v = over ? dropped(d, over) : null;
      const span = v ? dayOf(v, tz) : null;
      const days = new Set<string>();
      if (span?.start) for (let x = span.start; x <= span.end && days.size < 62; x = addDays(x, 1)) days.add(x);
      setDrop(days);
    },
    onPointerUp() {
      const d = live.current;
      live.current = null;
      setDrop(new Set());
      if (!d?.moved) return;
      dragged.current = true;
      const v = d.over ? dropped(d, d.over) : null;
      if (v && prop && JSON.stringify(v) !== JSON.stringify(d.ev.value)) moveTo(d.ev, v);
    },
    onPointerCancel() {
      live.current = null;
      setDrop(new Set());
    },
    onClick(ev) {
      // The press that ended a drag is no click.
      if (dragged.current) {
        dragged.current = false;
        return;
      }
      props.onOpenRow(ev.id);
    },
  };

  // ---- keyboard ----
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    const platform = currentPlatform();
    const evEl = target.closest<HTMLElement>('[data-cal-event]');
    if (evEl) {
      const r = evEl.dataset.row ? refOf(evEl.dataset.row) : null;
      if (r && rowMenu.onMenuKey(e, r)) return;
      const action = eventAction(e, platform);
      const ev = events.find((x) => x.id === evEl.dataset.row);
      if (!action || !ev) return;
      // An event in the "+{n} daha" popover: its own list, closed by the popover's Esc.
      const list = evEl.closest<HTMLElement>('[data-cal-list]');
      if (action.kind === 'leave') {
        if (list || !claim(e.nativeEvent)) return;
        e.preventDefault();
        gridRef.current?.querySelector<HTMLElement>(`[data-cal-focus="${focusDay}"]`)?.focus();
        return;
      }
      if (action.kind === 'step') {
        // ↑/↓ through the day's events (lane order) and on to its "+{n} daha" (review M12).
        const days = (evEl.dataset.days ?? '').split(' ');
        const day = days.includes(focusDay) ? focusDay : days[0]!;
        const items = list
          ? [...list.querySelectorAll<HTMLElement>('[data-cal-event]')]
          : [
              ...[...(gridRef.current?.querySelectorAll<HTMLElement>('[data-cal-event]') ?? [])]
                .filter((el) => (el.dataset.days ?? '').split(' ').includes(day))
                .sort((x, y) => Number(x.dataset.lane) - Number(y.dataset.lane)),
              ...(gridRef.current?.querySelectorAll<HTMLElement>(`[data-cal-day="${day}"] [data-testid="cal-more"]`) ?? []),
            ];
        const to = items[items.indexOf(evEl) + action.by];
        if (to) {
          e.preventDefault();
          to.focus();
        }
        return;
      }
      e.preventDefault();
      if (action.kind === 'open') {
        setMore(null);
        return props.onOpenRow(ev.id);
      }
      if (!ev.editable || !ev.value || !prop) return;
      const next = action.kind === 'move' ? shiftDate(ev.value, action.days) : resizeBy(ev.value, 'end', action.days);
      moveTo(ev, next);
      if (list) {
        pendingFocus.current = { listed: ev.id };
        return;
      }
      if (action.kind === 'move') {
        const day = addDays(focusDay, action.days);
        if (!allDays.has(day)) setAnchor(day);
        setFocusDay(day);
      }
      pendingFocus.current = { event: ev.id };
      return;
    }
    const dayEl = target.closest<HTMLElement>('[data-cal-focus]');
    if (!dayEl) return;
    const day = dayEl.dataset.calFocus!;
    const action = dayAction(e);
    if (action === 'create') {
      e.preventDefault();
      void create(day);
      return;
    }
    if (action === 'first-event') {
      const first = [...(gridRef.current?.querySelectorAll<HTMLElement>('[data-cal-event]') ?? [])]
        .filter((el) => (el.dataset.days ?? '').split(' ').includes(day))
        .sort((a, b) => Number(a.dataset.lane) - Number(b.dataset.lane))[0];
      if (first) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    const m2 = modsOf(e, platform);
    const next = nextDay(day, e.key, { shift: m2.shift, mod: m2.mod || m2.other, alt: m2.alt }, weekStart, { mode, today });
    if (next === null) return;
    e.preventDefault();
    goTo(next, day, e.key);
  };

  const title = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${anchor.slice(0, 7)}-01T00:00:00Z`));
  const dateLike = dateLikeProperties(store.dbId, schema);
  const automatic = !!prop && !dateWritable && props.canAddRows;
  const truncated = !!prop && state.status === 'ready' && state.total > state.rows.length;
  const moreEvents = more ? events.filter((ev) => ev.start <= more.day && ev.end >= more.day).sort((a, b) => daysBetween(b.start, b.end) - daysBetween(a.start, a.end) || (a.time ?? '').localeCompare(b.time ?? '')) : [];
  const fullDate = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

  if (!prop) {
    return (
      <div className="cal-view" data-testid="calendar">
        <div className="cal-empty" data-testid="cal-no-date-property">
          <p className="db-empty-note">{mc.chooseDate}</p>
          {props.canEditView &&
            (dateLike.length > 0 ? (
              <label className="cal-choose">
                <span>{mc.showBy}</span>
                <select
                  className="text-input"
                  value=""
                  data-testid="cal-choose-date"
                  onChange={(e) => e.currentTarget.value && props.onPatch({ calendar: { ...view.calendar, date_property: e.currentTarget.value } })}
                >
                  <option value="">{mc.none}</option>
                  {dateLike.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              props.onAddDateProperty && (
                <button type="button" className="secondary-button db-small-button" data-testid="cal-add-date-property" onClick={props.onAddDateProperty}>
                  {mc.addDateProperty}
                </button>
              )
            ))}
        </div>
      </div>
    );
  }

  const header = shownDays(weeks[0]!);
  const rowProps = {
    today, focusDay, drop, counts, canCreate, bar,
    onCreate: (day: string) => void create(day),
    onMore: (day: string, el: HTMLElement) => setMore({ day, anchor: el }),
    onFocusDay: (day: string) => setFocusDay(day),
  };
  return (
    <div className="cal-view" data-testid="calendar">
      <div className="cal-head">
        <h2 className="cal-title" data-testid="cal-title">
          {title}
        </h2>
        <div className="cal-tools">
          <button
            type="button"
            className={`secondary-button db-small-button cal-no-date-toggle${noDateOpen ? ' open' : ''}`}
            data-testid="cal-no-date-toggle"
            aria-pressed={noDateOpen}
            aria-label={mc.noDateCount(undatedTotal)}
            onClick={() => setNoDateOpen((o) => !o)}
          >
            {mc.noDate}
            <span className="cal-count" aria-hidden>
              {undatedTotal}
            </span>
          </button>
          {!phone && (
          <div className="cal-modes" role="group" aria-label={mc.defaultView}>
            {(['month', 'week'] as const).map((mm) => (
              <button key={mm} type="button" className={`text-button cal-mode${mode === mm ? ' active' : ''}`} aria-pressed={mode === mm} data-testid={`cal-mode-${mm}`} onClick={() => setMode(mm)}>
                {mm === 'month' ? mc.month : mc.week}
              </button>
            ))}
          </div>
          )}
          <button type="button" className="icon-button" data-testid="cal-prev" aria-label={mode === 'month' ? mc.prevMonth : mc.prevWeek} onClick={() => navigate(-1)}>
            <ChevronLeft size={16} aria-hidden />
          </button>
          <button type="button" className="secondary-button db-small-button" data-testid="cal-today" onClick={goToday}>
            {mc.today}
          </button>
          <button type="button" className="icon-button" data-testid="cal-next" aria-label={mode === 'month' ? mc.nextMonth : mc.nextWeek} onClick={() => navigate(1)}>
            <ChevronRight size={16} aria-hidden />
          </button>
        </div>
      </div>
      {automatic && (
        <p className="cal-note" data-testid="cal-automatic">
          {mc.automatic}
        </p>
      )}
      {truncated && (
        <p className="cal-note" role="status" data-testid="cal-truncated">
          {mc.truncated}
        </p>
      )}
      <div className="cal-body">
        {phone ? (
          <Agenda days={agendaDays(events, monthSpan(anchor), today)} today={today} onOpen={props.onOpenRow} />
        ) : (
        <div ref={gridRef} role="grid" aria-label={view.name || m.database.views.types.calendar} className={`cal-grid cal-${mode}`} data-testid="cal-grid" onKeyDown={onKeyDown}>
          {mode === 'month' ? (
            <MonthGrid {...rowProps} month={month} events={events} header={header} weeks={weeks.map(shownDays)} />
          ) : (
            <WeekGrid {...rowProps} events={events} days={shownDays(weeks[0]!)} />
          )}
        </div>
        )}
        {noDateOpen && <NoDateList rows={undated} hasMore={state.noDate?.hasMore ?? false} bar={bar} onLoadMore={() => void store.loadMoreNoDate()} />}
      </div>
      {rowMenu.node}
      <p className="db-sr-only" role="status" aria-live="polite" data-testid="cal-live">
        {said}
      </p>
      {more && (
        <Popover anchor={more.anchor} onClose={() => setMore(null)} label={mc.dayPages(fullDate.format(new Date(`${more.day}T00:00:00Z`)))} width={260} className="cal-more-pop">
          <div className="cal-pop-title">{fullDate.format(new Date(`${more.day}T00:00:00Z`))}</div>
          <ul className="cal-pop-list" data-testid="cal-more-list" data-cal-list="" onKeyDown={onKeyDown}>
            {moreEvents.map((ev) => (
              <li key={ev.id}>
                <button
                  type="button"
                  className={`cal-pop-item tag-${ev.color}`}
                  data-testid="cal-more-item"
                  data-cal-event=""
                  data-row={ev.id}
                  data-days={more.day}
                  aria-label={mc.eventLabel(`${ev.time ? `${ev.time} ` : ''}${ev.title || m.untitled}`, ev.dateText)}
                  onClick={() => {
                    setMore(null);
                    props.onOpenRow(ev.id);
                  }}
                >
                  {ev.time && <span className="cal-bar-time">{ev.time}</span>}
                  <span className="cal-bar-title">{ev.title || m.untitled}</span>
                </button>
              </li>
            ))}
          </ul>
        </Popover>
      )}
    </div>
  );
}

/** `anchor` (an ISO day) moved by a month, on the first of that month. */
function addMonthsKey(anchor: string, n: number): string {
  const [y, mo] = anchor.split('-').map(Number) as [number, number];
  const total = y * 12 + (mo - 1) + n;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}-01`;
}

/** The first and last day of the month holding `anchor`. */
function monthSpan(anchor: string): { start: string; end: string } {
  return { start: `${anchor.slice(0, 7)}-01`, end: addDays(addMonthsKey(anchor, 1), -1) };
}

/** `value` with its `edge` moved by `days` from its own stored day (its time and zone kept; resizeDate clamps). */
function resizeBy(value: DateValue, edge: 'start' | 'end', days: number): DateValue {
  const stored = (edge === 'start' ? value.start : (value.end ?? value.start)).slice(0, 10);
  return resizeDate(value, edge, addDays(stored, days));
}
