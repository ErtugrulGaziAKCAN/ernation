import type { PointerEvent as ReactPointerEvent } from 'react';
import { useId } from 'react';
import { useT } from '../../i18n';
import { PageIcon } from '../../page/PageIcon';
import type { BarHandlers, CalEvent } from './MonthGrid';

// The calendar's "Tarihsiz" panel (Plan 5 Task 13): the view's rows whose date property is empty
// (its `no_date` query, on the reader's masked rows: a restricted date formula is one of them, F5).
// A press opens a row; a row the reader may edit can be dragged onto a day, which gives it that date.

export function NoDateList(props: {
  rows: CalEvent[];
  /** Undated rows not loaded yet ("Daha fazla yükle"). */
  hasMore: boolean;
  bar: BarHandlers;
  onLoadMore(): void;
}) {
  const m = useT();
  const mc = m.database.calendar;
  const heading = useId();
  const canDrag = props.rows.some((r) => r.editable);
  return (
    <aside className="cal-panel" aria-labelledby={heading} data-testid="cal-no-date-panel">
      <h3 className="cal-panel-title" id={heading}>
        {mc.noDate}
      </h3>
      {props.rows.length === 0 ? (
        <p className="cal-panel-note">{mc.noDateEmpty}</p>
      ) : (
        <>
          {canDrag && (
            <p className="cal-panel-note">
              {mc.noDateHint} {mc.noDateKeys}
            </p>
          )}
          <ul className="cal-panel-list">
            {props.rows.map((ev) => (
              <li key={ev.id}>
                <button
                  type="button"
                  className={`cal-panel-row${ev.editable ? ' editable' : ''}`}
                  data-testid="cal-no-date-row"
                  data-row={ev.id}
                  onPointerDown={(e: ReactPointerEvent<HTMLElement>) => props.bar.onPointerDown(e, ev, 'move')}
                  onPointerMove={props.bar.onPointerMove}
                  onPointerUp={props.bar.onPointerUp}
                  onPointerCancel={props.bar.onPointerCancel}
                  onClick={() => props.bar.onClick(ev)}
                  onContextMenu={(e) => props.bar.onContextMenu?.(e, ev)}
                >
                  <PageIcon icon={ev.icon} size={16} hidden />
                  <span className="cal-panel-row-title">{ev.title || m.untitled}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {props.hasMore && (
        <button type="button" className="text-button cal-panel-more" onClick={props.onLoadMore}>
          {m.database.loadMore}
        </button>
      )}
    </aside>
  );
}
