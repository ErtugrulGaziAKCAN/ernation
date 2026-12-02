import type { PropertyDef } from '@ernation/shared';
import type { DbRow } from '../../api';
import { CheckboxCell } from './CheckboxCell';
import { DateCell } from './DateCell';
import { FilesCell } from './FilesCell';
import { cellView, valueOf, writable, type CellCtx } from './index';
import { LinkCell } from './LinkCell';
import { NumberCell } from './NumberCell';
import { PeopleCell } from './PeopleCell';
import { PlaceCell } from './PlaceCell';
import { ReadOnlyCell, type Place } from './ReadOnlyCell';
import { RelationCell } from './RelationCell';
import { SelectCell } from './SelectCell';
import { TextCell } from './TextCell';

// One property's value on one row, in the table or on the row page: the editor of its type when
// the reader may write it, else its value (ReadOnlyCell). `onWrite` gets the property id and value.

export function PropertyCell({
  prop,
  row,
  ctx,
  place,
  editable,
  onWrite,
  autoEdit,
}: {
  prop: PropertyDef;
  row: DbRow;
  ctx: CellCtx;
  place: Place;
  /** The reader may write this row's values. */
  editable: boolean;
  onWrite(propId: string, value: unknown): void;
  /** A text cell starts as a field (a new row's title). */
  autoEdit?: boolean;
}) {
  const view = cellView(prop, row, ctx);
  const label = prop.name;
  // A relation to a database the reader cannot see names no target: its pages cannot be picked.
  const relationOpen = prop.type !== 'relation' || !!prop.config.target;
  if (!editable || !writable(prop) || !relationOpen) return <ReadOnlyCell view={view} place={place} label={label} />;
  const value = valueOf(prop, row);
  const common = { view, place, label, onWrite: (v: unknown) => onWrite(prop.id, v) };
  switch (prop.type) {
    case 'title':
    case 'rich_text':
      return <TextCell prop={prop} value={value} autoEdit={autoEdit} {...common} />;
    case 'number':
      return <NumberCell prop={prop} value={value} {...common} />;
    case 'url':
    case 'email':
    case 'phone':
      return <LinkCell prop={prop} value={value} {...common} />;
    case 'select':
    case 'multi_select':
    case 'status':
      return <SelectCell prop={prop} value={value} {...common} />;
    case 'date':
      return <DateCell value={value} template={ctx.template} {...common} />;
    case 'people':
      return <PeopleCell value={value} limit={prop.config.limit} template={ctx.template} {...common} />;
    case 'files':
      return <FilesCell value={value} rowId={row.id} {...common} />;
    case 'checkbox':
      return <CheckboxCell {...common} />;
    case 'relation':
      return <RelationCell prop={prop} value={value} {...common} />;
    case 'place':
      return <PlaceCell value={value} {...common} />;
    default:
      return <ReadOnlyCell view={view} place={place} label={label} />;
  }
}
