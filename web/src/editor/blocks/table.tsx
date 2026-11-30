import { MenuItem } from '../../ui/Popover';
import { useT } from '../../i18n';
import type { TableWidths } from './logic';
import { fitTableToPage, setHeaderColumn, setHeaderRow, tableHeaders } from './table-ops';

// Simple tables (parity 2.6 "Basit tablo"): BlockNote's table with header rows and columns,
// cell text and background colours, merged and split cells, column widths dragged and rows
// dragged (editor options in options.ts). The block menu (BlockMenu.tsx) of a table adds
// "Başlık satırı", "Başlık sütunu" and "Sayfaya sığdır" / "Fit to page width" (every column
// width back to automatic). All three change the live table in place (table-ops.ts), so a
// cell typed in while the menu was open stays.

type Editor = Parameters<typeof fitTableToPage>[0];

/** The table rows of the block menu; the state shown is read when the menu draws, the change when clicked (the menu then closes). */
export function TableMenuItems(props: { editor: Editor; blockId: string; header: { row: string; col: string }; done: (fn: () => void) => () => void }) {
  const { editor, blockId, header, done } = props;
  const m = useT();
  const block = editor.getBlock(blockId) as { type: string; content?: unknown } | undefined;
  if (!block || block.type !== 'table') return null;
  const headers = tableHeaders(editor, blockId);
  const fitted = ((block.content as TableWidths | undefined)?.columnWidths ?? []).every((w) => w == null);
  return (
    <>
      <MenuItem kind="checkbox" checked={headers.row} label={header.row} onSelect={done(() => setHeaderRow(editor, blockId, !tableHeaders(editor, blockId).row))} />
      <MenuItem kind="checkbox" checked={headers.col} label={header.col} onSelect={done(() => setHeaderColumn(editor, blockId, !tableHeaders(editor, blockId).col))} />
      <MenuItem kind="checkbox" checked={fitted} label={m.editor.table.fitToPage} onSelect={done(() => fitTableToPage(editor, blockId))} />
    </>
  );
}
