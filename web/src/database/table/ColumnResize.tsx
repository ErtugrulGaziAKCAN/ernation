import { MAX_VIEW_WIDTH, MIN_VIEW_WIDTH } from '@ernation/shared';
import { useRef, type PointerEvent } from 'react';
import { useT } from '../../i18n';

// A column's width (Plan 5 Task 5, parity "Sütun genişliği"): with `edit`, dragging the header's
// right edge resizes the column (at least 32 px); the width shows while dragging and is saved in the
// view's `widths` when the pointer comes up, for everyone.

/** A width as a view stores it: whole px within the view model's bounds. */
export const clampWidth = (w: number) => Math.round(Math.min(MAX_VIEW_WIDTH, Math.max(MIN_VIEW_WIDTH, w)));

export function ColumnResize(props: { name: string; width: number; onResize(width: number): void; onDone(width: number): void }) {
  const m = useT();
  const drag = useRef<{ x: number; width: number; last: number } | null>(null);
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, width: props.width, last: props.width };
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    d.last = clampWidth(d.width + e.clientX - d.x);
    props.onResize(d.last);
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (d.last !== d.width) props.onDone(d.last);
  };
  return (
    <div
      className="db-col-resize"
      data-testid="db-col-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={m.database.tableView.resize(props.name)}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
    />
  );
}
