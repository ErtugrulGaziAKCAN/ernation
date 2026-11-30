import { SideMenuExtension } from '@blocknote/core/extensions';
import {
  BlockColorsItem,
  DragHandleMenu,
  RemoveBlockItem,
  SideMenu,
  useBlockNoteEditor,
  useComponentsContext,
  useDictionary,
  useExtensionState,
  type SideMenuProps,
} from '@blocknote/react';
import type { ReactNode } from 'react';
import { useT } from '../../i18n';
import type { TableWidths } from './logic';
import { fitTableToPage, setHeaderColumn, setHeaderRow, tableHeaders } from './table-ops';

// Simple tables (parity 2.6 "Basit tablo"): BlockNote's table with header rows and columns,
// cell text and background colours, merged and split cells, column widths dragged and rows
// dragged (editor options in options.ts). The block's handle menu has "Başlık satırı",
// "Başlık sütunu" and "Sayfaya sığdır" / "Fit to page width" (every column width back to
// automatic). All three change the live table in place (table-ops.ts), so a cell typed in
// while the menu was open stays. (Task 7 rebuilds this menu; the table items stay in it.)

type AnyBlock = { id: string; type: string; content?: unknown };
type Editor = Parameters<typeof fitTableToPage>[0] & { isEditable: boolean };

/** The table the side menu is on, when the page can be edited. */
function useMenuTable(): { editor: Editor; block: AnyBlock } | null {
  const editor = useBlockNoteEditor();
  const block = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block as AnyBlock | undefined });
  if (!block || block.type !== 'table' || !editor.isEditable) return null;
  return { editor: editor as unknown as Editor, block };
}

function TableItem({ checked, onClick, children }: { checked: boolean; onClick: () => void; children: ReactNode }) {
  const Components = useComponentsContext()!;
  return (
    <Components.Generic.Menu.Item className="bn-menu-item" checked={checked} onClick={onClick}>
      {children}
    </Components.Generic.Menu.Item>
  );
}

function TableItems() {
  const m = useT();
  const dict = useDictionary();
  const table = useMenuTable();
  if (!table) return null;
  const { editor, block } = table;
  const headers = tableHeaders(editor, block.id);
  const fitted = (block.content as TableWidths).columnWidths.every((w) => w == null);
  return (
    <>
      <TableItem checked={headers.row} onClick={() => setHeaderRow(editor, block.id, !tableHeaders(editor, block.id).row)}>
        {dict.drag_handle.header_row_menuitem}
      </TableItem>
      <TableItem checked={headers.col} onClick={() => setHeaderColumn(editor, block.id, !tableHeaders(editor, block.id).col)}>
        {dict.drag_handle.header_column_menuitem}
      </TableItem>
      <TableItem checked={fitted} onClick={() => fitTableToPage(editor, block.id)}>
        {m.editor.table.fitToPage}
      </TableItem>
    </>
  );
}

function BlockHandleMenu() {
  const dict = useDictionary();
  return (
    <DragHandleMenu>
      <RemoveBlockItem>{dict.drag_handle.delete_menuitem}</RemoveBlockItem>
      <BlockColorsItem>{dict.drag_handle.colors_menuitem}</BlockColorsItem>
      <TableItems />
    </DragHandleMenu>
  );
}

/** The side menu (+ and the drag handle) with our handle menu. */
export function EditorSideMenu(props: SideMenuProps) {
  return <SideMenu {...props} dragHandleMenu={BlockHandleMenu} />;
}
