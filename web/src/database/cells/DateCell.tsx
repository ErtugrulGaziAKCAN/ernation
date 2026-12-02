import { useState } from 'react';
import { CellButton, type EditProps } from './CellButton';
import { DatePicker } from './DatePicker';

// A date (or a range, with a time and its zone): the cell opens the date picker, which writes the
// value when it closes (a press outside it, Escape). On a template's page it offers "Bugün" and
// "Şimdi" as tokens (Plan 6 Task 8).

export function DateCell({ value, template, ...props }: EditProps & { value: unknown; template?: boolean }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <CellButton view={props.view} place={props.place} label={props.label} open={!!anchor} onOpen={(el) => !anchor && setAnchor(el)} />
      {anchor && <DatePicker value={value} label={props.label} anchor={anchor} template={template} onWrite={props.onWrite} onClose={() => setAnchor(null)} />}
    </>
  );
}
