import { useState } from 'react';
import { CellButton, type EditProps } from './CellButton';
import { DatePicker } from './DatePicker';

// A date (or a range, with a time and its zone): the cell opens the date picker, which writes the
// value when it closes (a press outside it, Escape).

export function DateCell({ value, ...props }: EditProps & { value: unknown }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => !anchor && setAnchor(el)} />
      {anchor && <DatePicker value={value} label={props.label} anchor={anchor} onWrite={props.onWrite} onClose={() => setAnchor(null)} />}
    </>
  );
}
