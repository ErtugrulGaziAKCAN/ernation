import type { Command, EditorState } from 'prosemirror-state';
import { addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, deleteColumn, deleteRow, isInTable } from 'prosemirror-tables';

// A table's row and column actions for the caret's cell, as the phone keyboard bar's "Tablo" sheet runs them (KeyboardBar.tsx).
// BlockNote's own table handles appear on hover and lean on a hovered cell, so a phone (no hover) gets these instead: the
// prosemirror-tables commands BlockNote's handle menu runs, applied to the cell the caret is in. A command that cannot run
// (deleting a table's only row or column) answers false without a dispatch, which is how the sheet greys it out.

export type TableAction = { key: 'rowAbove' | 'rowBelow' | 'colLeft' | 'colRight' | 'deleteRow' | 'deleteCol'; command: Command; danger?: boolean };

export const TABLE_ACTIONS: readonly TableAction[] = [
  { key: 'rowAbove', command: addRowBefore },
  { key: 'rowBelow', command: addRowAfter },
  { key: 'colLeft', command: addColumnBefore },
  { key: 'colRight', command: addColumnAfter },
  { key: 'deleteRow', command: deleteRow, danger: true },
  { key: 'deleteCol', command: deleteColumn, danger: true },
];

/** Whether the selection is in a table cell. */
export const inTable = (state: EditorState): boolean => isInTable(state);
