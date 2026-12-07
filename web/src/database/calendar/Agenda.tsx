import { useMemo } from 'react';
import { useLocale, useT } from '../../i18n';
import { PageIcon } from '../../page/PageIcon';
import type { AgendaDay } from './agenda-days';

// The calendar's phone body (mobile web plan Task 3.4): a heading per day, each event a 44 px row
// (title and time); a tap opens the row (full screen on a phone, Task 3.3).

export function Agenda(props: { days: AgendaDay[]; today: string; onOpen(rowId: string): void }) {
  const m = useT();
  const mc = m.database.calendar;
  const locale = useLocale();
  const long = useMemo(() => new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }), [locale]);
  const withEvents = props.days.filter((d) => d.events.length > 0);
  return (
    <div className="cal-agenda" role="list" aria-label={m.phone.agendaLabel} data-testid="cal-agenda">
      {withEvents.length === 0 && (
        <p className="cal-agenda-empty" data-testid="cal-agenda-empty">
          {m.phone.agendaEmpty}
        </p>
      )}
      {props.days.map((d) => (
        <section key={d.day} className={`cal-agenda-day${d.day === props.today ? ' today' : ''}`} role="listitem" data-day={d.day} data-testid="cal-agenda-day">
          <h3 className="cal-agenda-heading">{long.format(new Date(`${d.day}T00:00:00Z`))}</h3>
          {d.events.map((ev) => (
            <button
              key={ev.id}
              type="button"
              className="cal-agenda-event"
              data-testid="cal-agenda-event"
              data-row={ev.id}
              aria-label={mc.eventLabel(`${ev.time ? `${ev.time} ` : ''}${ev.title || m.untitled}`, ev.dateText)}
              onClick={() => props.onOpen(ev.id)}
            >
              <span className={`cal-agenda-dot tag-${ev.color}`} aria-hidden />
              {ev.icon && <PageIcon icon={ev.icon} size={16} hidden />}
              <span className="cal-agenda-title">{ev.title || m.untitled}</span>
              {ev.time && <span className="cal-agenda-time">{ev.time}</span>}
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}
