import { forwardRef, type ReactNode } from 'react';
import type { CellView } from './index';
import { CellContent, type Place } from './ReadOnlyCell';

// The button a writable cell is (the whole cell): it shows the value and opens the cell's editor.
// Its name is its value; an empty cell is named by its property.

export type EditProps = {
  view: CellView;
  place: Place;
  /** The property's name. */
  label: string;
  /** Writes the property's new value (null clears it). */
  onWrite(value: unknown): void;
};

const nameless = (v: CellView) => v.kind === 'empty' || (v.kind === 'people' && v.people.every((p) => !p.name)) || v.kind === 'check';

export const CellButton = forwardRef<HTMLButtonElement, { view: CellView; place: Place; label: string; open?: boolean; onOpen(el: HTMLButtonElement): void; children?: ReactNode; popup?: boolean }>(
  function CellButton({ view, place, label, open, onOpen, children, popup = true }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        className={`db-cell-button${open ? ' open' : ''}`}
        aria-label={nameless(view) ? label : undefined}
        aria-haspopup={popup ? 'dialog' : undefined}
        aria-expanded={popup ? !!open : undefined}
        data-testid="db-cell-value"
        data-nav=""
        onClick={(e) => onOpen(e.currentTarget)}
      >
        {children ?? <CellContent view={view} place={place} links={false} label={label} />}
      </button>
    );
  },
);
