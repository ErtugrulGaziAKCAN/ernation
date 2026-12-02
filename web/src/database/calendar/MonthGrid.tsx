import { placeEvents, type DateValue, type OptionColor } from '@ernation/shared';
import { Plus } from 'lucide-react';
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { useLocale, useT } from '../../i18n';
import { PageIcon } from '../../page/PageIcon';
import { currentPlatform } from '../../editor/shortcuts';
import { eventKeys } from './calendar-keys';

// The calendar's grid rows (Plan 5 Task 13): a row of days with each day's number (its focusable
// part, roving tabindex) and "+" in the day's top line, the event bars laid out in lanes below it
// (`placeEvents`), and "+{n} daha" under them. A bar is drawn from the cell of its first shown day
// and spans the days it covers; the row positions it, so no cell holds another's controls. The
// month view stacks six rows (3 lanes each), the week view one row (WeekGrid.tsx).

/** An event as the grid draws it: a row with a date in the window, its days as the reader sees them. */
export type CalEvent = {
  id: string;
  title: string;
  icon: string | null;
  /** The stored date (null for a computed property the calendar only reads). */
  value: DateValue | null;
  start: string;
  end: string;
  /** Its start time ('HH:mm') when it has one. */
  time: string | null;
  /** Its date or range as text, in its accessible name (Task 13 review I3). */
  dateText: string;
  color: OptionColor | 'gray';
  /** The reader may move and resize it. */
  editable: boolean;
};

/** What a bar's pointer does (Calendar.tsx: drag to move, its edges to resize, a press to open). */
export type BarHandlers = {
  onPointerDown(e: ReactPointerEvent<HTMLElement>, ev: CalEvent, kind: 'move' | 'start' | 'end'): void;
  onPointerMove(e: ReactPointerEvent<HTMLElement>): void;
  onPointerUp(e: ReactPointerEvent<HTMLElement>): void;
  onPointerCancel(e: ReactPointerEvent<HTMLElement>): void;
  onClick(ev: CalEvent): void;
  /** A right click: the row's menu ("Çoğalt", "Sil", P5-R83 I3). */
  onContextMenu?(e: ReactMouseEvent<HTMLElement>, ev: CalEvent): void;
};

export type DayRowProps = {
  /** The days shown, in order (a week, or its weekdays). */
  days: string[];
  today: string;
  focusDay: string;
  /** The month the grid shows (1–12): days outside it read tertiary; null in week mode. */
  month: number | null;
  events: CalEvent[];
  /** Bars per day at most (Infinity: every lane). */
  maxLanes: number;
  /** Week mode: events with a time are listed under the lanes, in time order. */
  timed?: CalEvent[];
  /** Days a drag would give the dragged event. */
  drop: ReadonlySet<string>;
  /** Events covering each day (the day's "{n} sayfa"). */
  counts: ReadonlyMap<string, number>;
  canCreate: boolean;
  bar: BarHandlers;
  onCreate(day: string): void;
  onMore(day: string, anchor: HTMLElement): void;
  onFocusDay(day: string): void;
};

const isoMonth = (day: string) => Number(day.slice(5, 7));
const isoDate = (day: string) => new Date(`${day}T00:00:00Z`);

/** One event's bar (or, in week mode, a timed event's line). */
function EventBar(props: { ev: CalEvent; bar: BarHandlers; style?: CSSProperties; days?: string; lane?: number; cutStart?: boolean; cutEnd?: boolean; timedLine?: boolean }) {
  const m = useT();
  const { ev, bar } = props;
  const mc = m.database.calendar;
  const label: ReactNode = (
    <>
      {ev.icon && (
        <span className="cal-bar-icon">
          <PageIcon icon={ev.icon} size={14} hidden />
        </span>
      )}
      {ev.time && <span className="cal-bar-time">{ev.time}</span>}
      <span className="cal-bar-title">{ev.title || m.untitled}</span>
    </>
  );
  const resizable = ev.editable && !props.timedLine;
  const keys = ev.editable ? eventKeys(currentPlatform()) : null;
  return (
    <button
      type="button"
      tabIndex={-1}
      className={`cal-bar tag-${ev.color}${props.timedLine ? ' cal-timed' : ''}${props.cutStart ? ' cut-start' : ''}${props.cutEnd ? ' cut-end' : ''}${ev.editable ? ' editable' : ''}`}
      style={props.style}
      data-testid="cal-event"
      aria-label={m.database.calendar.eventLabel(`${ev.time ? `${ev.time} ` : ''}${ev.title || m.untitled}`, ev.dateText)}
      data-cal-event=""
      title={keys ? mc.eventKeys(keys.move, keys.extend) : undefined}
      aria-keyshortcuts={keys?.aria}
      data-row={ev.id}
      data-days={props.days}
      data-lane={props.lane ?? 0}
      onPointerDown={(e) => bar.onPointerDown(e, ev, 'move')}
      onPointerMove={bar.onPointerMove}
      onPointerUp={bar.onPointerUp}
      onPointerCancel={bar.onPointerCancel}
      onClick={() => bar.onClick(ev)}
      onContextMenu={(e) => bar.onContextMenu?.(e, ev)}
    >
      {resizable && !props.cutStart && (
        <span className="cal-handle start" data-testid="cal-handle-start" title={mc.moveStart} aria-hidden onPointerDown={(e) => bar.onPointerDown(e, ev, 'start')} />
      )}
      {label}
      {resizable && !props.cutEnd && <span className="cal-handle end" data-testid="cal-handle-end" title={mc.moveEnd} aria-hidden onPointerDown={(e) => bar.onPointerDown(e, ev, 'end')} />}
    </button>
  );
}

/** One row of days: the grid's `role="row"`, its days `role="gridcell"`. */
export function DayRow(props: DayRowProps) {
  const m = useT();
  const locale = useLocale();
  const mc = m.database.calendar;
  const { days } = props;
  const { bars, more } = placeEvents(props.events, days, props.maxLanes);
  const lanes = bars.reduce((n, b) => Math.max(n, b.lane + 1), 0);
  const byId = new Map(props.events.map((e) => [e.id, e]));
  const full = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const firstOfMonth = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const style = { '--cal-cols': days.length, '--cal-lanes': Number.isFinite(props.maxLanes) ? Math.min(lanes, props.maxLanes) : lanes } as CSSProperties;
  return (
    <div role="row" className="cal-row" style={style} data-week={days[0]}>
      {days.map((day, col) => {
        const date = isoDate(day);
        const n = props.counts.get(day) ?? 0;
        const label = mc.day(full.format(date), mc.pages(n));
        const outside = props.month !== null && isoMonth(day) !== props.month;
        const focused = day === props.focusDay;
        const hidden = more[day] ?? 0;
        const timed = props.timed?.filter((e) => e.start === day) ?? [];
        return (
          <div
            key={day}
            role="gridcell"
            aria-selected={focused}
            className={`cal-day${outside ? ' outside' : ''}${day === props.today ? ' today' : ''}${props.drop.has(day) ? ' drop' : ''}`}
            data-cal-day={day}
          >
            <div className="cal-day-head">
              <button
                type="button"
                className="cal-day-num"
                tabIndex={focused ? 0 : -1}
                data-cal-focus={day}
                data-testid="cal-day"
                aria-label={label}
                aria-current={day === props.today ? 'date' : undefined}
                onFocus={() => props.onFocusDay(day)}
              >
                {date.getUTCDate() === 1 && props.month !== null ? firstOfMonth.format(date) : date.getUTCDate()}
              </button>
              {props.canCreate && (
                <button type="button" className="icon-button cal-add" data-testid="cal-add" tabIndex={-1} aria-label={mc.newPageOn(full.format(date))} onClick={() => props.onCreate(day)}>
                  <Plus size={14} aria-hidden />
                </button>
              )}
            </div>
            <div className="cal-lanes" />
            {bars
              .filter((b) => b.col === col)
              .map((b) => (
                <EventBar
                  key={b.id}
                  ev={byId.get(b.id)!}
                  bar={props.bar}
                  days={days.slice(b.col, b.col + b.span).join(' ')}
                  lane={b.lane}
                  cutStart={b.cutStart}
                  cutEnd={b.cutEnd}
                  style={{ '--col': b.col, '--span': b.span, '--lane': b.lane } as CSSProperties}
                />
              ))}
            {timed.length > 0 && (
              <div className="cal-timed-list">
                {timed.map((ev) => (
                  <EventBar key={ev.id} ev={ev} bar={props.bar} days={day} timedLine />
                ))}
              </div>
            )}
            {hidden > 0 && (
              <button type="button" className="cal-more" data-testid="cal-more" tabIndex={-1} aria-haspopup="dialog" onClick={(e) => props.onMore(day, e.currentTarget)}>
                {mc.more(hidden)}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The weekday names over the grid's columns. */
export function WeekdayHeader({ days }: { days: string[] }) {
  const locale = useLocale();
  const name = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const long = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' });
  return (
    <div role="row" className="cal-weekdays" style={{ '--cal-cols': days.length } as CSSProperties}>
      {days.map((d) => (
        <div key={d} role="columnheader" className="cal-weekday" aria-label={long.format(isoDate(d))}>
          {name.format(isoDate(d))}
        </div>
      ))}
    </div>
  );
}

/** The month view: six rows of days, three lanes of bars each. */
export function MonthGrid(props: Omit<DayRowProps, 'days' | 'maxLanes' | 'timed'> & { weeks: string[][]; header: string[] }) {
  const { weeks, header, ...row } = props;
  return (
    <>
      <WeekdayHeader days={header} />
      {weeks.map((days) => (
        <DayRow key={days[0]} {...row} days={days} maxLanes={MONTH_LANES} />
      ))}
    </>
  );
}

/** Bars a month day shows before "+{n} daha". */
export const MONTH_LANES = 3;
