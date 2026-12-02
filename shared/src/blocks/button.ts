// The button block's template: the `blocks` prop is the JSON text of a Block[] that a click inserts
// next to the button (Plan 6 Task 11). A template holds no button, sub-page, database or column
// (validate.ts refuses them): a copy keeps its content and props, and a copied `pageId`,
// `databaseId` or `linkId` would point two blocks at one page, database or linked view.
import { MAX_BUTTON_BLOCKS_BYTES } from './spec';
import type { Block } from './types';
import { NOT_IN_TEMPLATE, parseBlocks } from './validate';

export { MAX_BUTTON_BLOCKS_BYTES };

const holdsForbidden = (blocks: Block[]): boolean => blocks.some((b) => NOT_IN_TEMPLATE.has(b.type) || holdsForbidden(b.children));

const encoder = new TextEncoder();

/** The template of a button block; a missing, oversized or invalid value, or one holding a button, sub-page, database or column (F13: the room does not validate what a client writes into Yjs), gives `[]`. */
export function buttonTemplate(block: Pick<Block, 'props'>): Block[] {
  const json = block.props?.blocks;
  if (typeof json !== 'string' || json === '') return [];
  if (json.length > MAX_BUTTON_BLOCKS_BYTES || encoder.encode(json).length > MAX_BUTTON_BLOCKS_BYTES) return [];
  try {
    const template = parseBlocks(JSON.parse(json)) ?? [];
    return holdsForbidden(template) ? [] : template;
  } catch {
    return [];
  }
}

/** A deep copy of `blocks` with a new id on every block and every child; content and props are unchanged. */
export function cloneWithNewIds(blocks: Block[], newId: () => string): Block[] {
  return blocks.map(({ children, ...rest }) => ({ ...structuredClone(rest), id: newId(), children: cloneWithNewIds(children, newId) }));
}
