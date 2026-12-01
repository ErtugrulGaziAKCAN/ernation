import { DayRow, WeekdayHeader, type CalEvent, type DayRowProps } from './MonthGrid';

// The calendar's week view (Plan 5 Task 13): seven columns (five without weekends), all-day and
// multi-day events in lanes with no lane limit, then each day's events with a time listed in time
// order (no hour grid, as Notion's week view without times; O).

export function WeekGrid(props: Omit<DayRowProps, 'maxLanes' | 'timed' | 'month' | 'events'> & { events: CalEvent[] }) {
  const { events, ...row } = props;
  // A single-day event with a time is a line of its day; anything longer is a bar.
  const timed = events.filter((e) => e.time !== null && e.start === e.end).sort((a, b) => (a.time! < b.time! ? -1 : a.time! > b.time! ? 1 : a.id < b.id ? -1 : 1));
  const allDay = events.filter((e) => !(e.time !== null && e.start === e.end));
  return (
    <>
      <WeekdayHeader days={row.days} />
      <DayRow {...row} month={null} events={allDay} timed={timed} maxLanes={Infinity} />
    </>
  );
}
