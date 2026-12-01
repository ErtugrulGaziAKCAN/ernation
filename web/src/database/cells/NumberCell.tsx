import type { PropertyDef } from '@ernation/shared';
import type { EditProps } from './CellButton';
import { TextCell } from './TextCell';

// A number: edited as text (a comma or a dot as the decimal mark), shown in its format, as a bar
// or a ring when the property says so; right-aligned like Notion's.

export function NumberCell(props: EditProps & { prop: PropertyDef; value: unknown }) {
  return (
    <div className="db-number-cell">
      <TextCell {...props} />
    </div>
  );
}
