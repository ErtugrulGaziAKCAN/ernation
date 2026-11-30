import { SideMenuExtension } from '@blocknote/core/extensions';
import {
  BlockColorsItem,
  DragHandleMenu,
  RemoveBlockItem,
  SideMenu,
  TableColumnHeaderItem,
  TableRowHeaderItem,
  useBlockNoteEditor,
  useComponentsContext,
  useDictionary,
  useExtensionState,
  type SideMenuProps,
} from '@blocknote/react';
import { useT } from '../../i18n';
import { fitToPage, type TableWidths } from './logic';

// Simple tables (parity 2.6 "Basit tablo"): BlockNote's table with header rows and columns,
// cell text and background colours, merged and split cells, column widths dragged and rows
// dragged (editor options in options.ts). The block's handle menu adds "Sayfaya sığdır" /
// "Fit to page width": every column width back to automatic (`null`), so the table spans the
// page. (Task 7 rebuilds this menu; the table items stay in it.)

type AnyBlock = { id: string; type: string; content?: unknown };

function FitToPageItem() {
  const m = useT();
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor();
  const block = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block as AnyBlock | undefined });
  if (!block || block.type !== 'table' || !editor.isEditable) return null;
  const content = block.content as TableWidths;
  const fitted = content.columnWidths.every((w) => w == null);
  return (
    <Components.Generic.Menu.Item
      className="bn-menu-item"
      checked={fitted}
      onClick={() => editor.updateBlock(block.id, { content: fitToPage(content) as never })}
    >
      {m.editor.table.fitToPage}
    </Components.Generic.Menu.Item>
  );
}

function BlockHandleMenu() {
  const dict = useDictionary();
  return (
    <DragHandleMenu>
      <RemoveBlockItem>{dict.drag_handle.delete_menuitem}</RemoveBlockItem>
      <BlockColorsItem>{dict.drag_handle.colors_menuitem}</BlockColorsItem>
      <TableRowHeaderItem>{dict.drag_handle.header_row_menuitem}</TableRowHeaderItem>
      <TableColumnHeaderItem>{dict.drag_handle.header_column_menuitem}</TableColumnHeaderItem>
      <FitToPageItem />
    </DragHandleMenu>
  );
}

/** The side menu (+ and the drag handle) with our handle menu. */
export function EditorSideMenu(props: SideMenuProps) {
  return <SideMenu {...props} dragHandleMenu={BlockHandleMenu} />;
}
