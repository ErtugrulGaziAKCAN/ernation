// BlockNote 0.57's own Block JSON shape, for the block types ErNation uses.
import type { BlockType } from './spec';

export type Styles = Partial<{
  bold: true;
  italic: true;
  underline: true;
  strike: true;
  code: true;
  textColor: string;
  backgroundColor: string;
}>;

export type StyledText = { type: 'text'; text: string; styles: Styles };
export type Link = { type: 'link'; href: string; content: StyledText[] };
export type Mention = {
  type: 'mention';
  props: { kind: 'user' | 'page' | 'date'; id: string; date: string; label: string };
  content: undefined;
};
export type InlineEquation = { type: 'inlineEquation'; props: { latex: string }; content: undefined };
export type InlineContent = StyledText | Link | Mention | InlineEquation;

export type TableCell = {
  type: 'tableCell';
  props: { backgroundColor: string; textColor: string; textAlignment: string; colspan: number; rowspan: number };
  content: InlineContent[];
};
export type TableContent = {
  type: 'tableContent';
  columnWidths: (number | null)[];
  headerRows?: number;
  headerCols?: number;
  rows: { cells: TableCell[] }[];
};

export type Block = {
  id: string;
  type: BlockType;
  props: Record<string, string | number | boolean>;
  content?: InlineContent[] | TableContent;
  children: Block[];
};

/** ProseMirror node JSON (`Node#toJSON`). */
export type PmNode = {
  type: string;
  attrs?: Record<string, unknown>;
  content?: PmNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
};
