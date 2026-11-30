import type { Node as PMNode } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';

// Table changes from the block's handle menu ("Başlık satırı", "Başlık sütunu", "Sayfaya
// sığdır") as small ProseMirror steps on the live table: cell types and column widths only.
// BlockNote's own items write the whole table back from the block the menu read when it
// opened, which would undo a cell someone typed in meanwhile (a collaborator, or this person
// with the menu open). These read the document at the moment of the click and leave every
// cell's content alone.

type EditorLike = {
  transact: <T>(fn: (tr: Transaction) => T) => T;
  getBlock: (id: string) => { type: string; content?: unknown } | undefined;
};

/** The table node of block `id` in `doc`, and its position. */
function tableOf(doc: PMNode, id: string): { node: PMNode; pos: number } | null {
  let found: { node: PMNode; pos: number } | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === 'blockContainer' && node.attrs.id === id && node.firstChild?.type.name === 'table') found = { node: node.firstChild, pos: pos + 1 };
    return !found;
  });
  return found;
}

/** Calls `fn` for every cell with its position, row index and index within its row. */
function eachCell(table: { node: PMNode; pos: number }, fn: (cell: PMNode, pos: number, row: number, index: number) => void) {
  table.node.forEach((row, rowOffset, r) => {
    row.forEach((cell, cellOffset, c) => fn(cell, table.pos + 1 + rowOffset + 1 + cellOffset, r, c));
  });
}

/** "Sayfaya sığdır": every column width back to automatic. */
export function fitTableToPage(editor: EditorLike, id: string) {
  editor.transact((tr) => {
    const table = tableOf(tr.doc, id);
    if (!table) return;
    eachCell(table, (cell, pos) => {
      if (cell.attrs.colwidth != null) tr.setNodeMarkup(pos, undefined, { ...cell.attrs, colwidth: null });
    });
  });
}

/** The table's header row and column as the document has them now. */
export function tableHeaders(editor: EditorLike, id: string): { row: boolean; col: boolean } {
  const content = editor.getBlock(id)?.content as { headerRows?: number; headerCols?: number } | undefined;
  return { row: !!content?.headerRows, col: !!content?.headerCols };
}

function setHeaders(editor: EditorLike, id: string, next: { row: boolean; col: boolean }) {
  editor.transact((tr) => {
    const table = tableOf(tr.doc, id);
    if (!table) return;
    const { tableHeader, tableCell } = tr.doc.type.schema.nodes;
    if (!tableHeader || !tableCell) return;
    eachCell(table, (cell, pos, row, index) => {
      const type = (next.row && row === 0) || (next.col && index === 0) ? tableHeader : tableCell;
      if (cell.type !== type) tr.setNodeMarkup(pos, type, cell.attrs);
    });
  });
}

/** "Başlık satırı": the first row as headers, or not. */
export function setHeaderRow(editor: EditorLike, id: string, on: boolean) {
  setHeaders(editor, id, { ...tableHeaders(editor, id), row: on });
}

/** "Başlık sütunu": the first cell of every row as a header, or not. */
export function setHeaderColumn(editor: EditorLike, id: string, on: boolean) {
  setHeaders(editor, id, { ...tableHeaders(editor, id), col: on });
}

/** The parts of prosemirror-tables' CellSelection the fills read. */
type CellSelectionLike = { forEachCell(f: (cell: PMNode, pos: number) => void): void };

/**
 * ⌘/Ctrl+R and ⌘/Ctrl+D in a simple table (parity 2.8 "Kısayollar: düzen"): the first selected
 * cell of each row (right) or of each column (down) is copied into the other selected cells.
 * The cells are read from the document now; only their content changes.
 */
export function fillCells(tr: Transaction, sel: CellSelectionLike, dir: 'right' | 'down'): boolean {
  const cells: { cell: PMNode; pos: number; row: number; col: number }[] = [];
  sel.forEachCell((cell, pos) => {
    const $pos = tr.doc.resolve(pos);
    cells.push({ cell, pos, row: $pos.before(), col: $pos.index() });
  });
  if (cells.length < 2) return false;
  const lines = new Map<number, typeof cells>();
  for (const c of cells) {
    const k = dir === 'right' ? c.row : c.col;
    lines.set(k, [...(lines.get(k) ?? []), c]);
  }
  let changed = false;
  for (const line of lines.values()) {
    line.sort((a, b) => a.pos - b.pos);
    const [source, ...rest] = line;
    for (const target of rest) {
      const from = tr.mapping.map(target.pos + 1);
      const to = tr.mapping.map(target.pos + target.cell.nodeSize - 1);
      tr.replaceWith(from, to, source!.cell.content);
      changed = true;
    }
  }
  return changed;
}
