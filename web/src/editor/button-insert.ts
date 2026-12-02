import { buttonTemplate, cloneWithNewIds, fileRefs, type Block } from '@ernation/shared';
import { carryFiles, isForeignFile } from '../page/file-copies';
import type { AnyEditor } from './actions';

// What a click on a button block does (Plan 6 Task 11, "Blok ekle"): a copy of the button's
// template goes in right next to it. Every block and child of the copy has a new id, so a second
// click makes another copy and never repeats an id. Files of another page (a button pasted from
// there) are copied under this page first, like any block carried to a page (file-copies.ts); files
// of this page are kept as they are. A failed file copy keeps the old address and shows the toast
// carryFiles raises.

/**
 * Inserts a copy of button `buttonId`'s template next to it: after it ("Düğmenin altına") or
 * before it ("Düğmenin üstüne"), the newest copy nearest to the button. An empty template, or a
 * button a collaborator deleted meanwhile, inserts nothing.
 */
export async function insertButtonBlocks(editor: AnyEditor, buttonId: string, pageId: string): Promise<void> {
  const button = editor.getBlock(buttonId) as Block | undefined;
  if (!button || button.type !== 'button') return;
  const template = buttonTemplate(button);
  if (template.length === 0) return;
  let copy = cloneWithNewIds(template, () => crypto.randomUUID());
  // The addresses the copy holds, through the same walk the duplicate scan and export use (F14).
  if (fileRefs(copy).some((url) => isForeignFile(url, pageId))) copy = await carryFiles(copy, pageId);
  // The button may have changed or gone while the files were copied: its position is read now.
  const now = editor.getBlock(buttonId) as Block | undefined;
  if (!now || now.type !== 'button') return;
  editor.insertBlocks(copy as never, buttonId, now.props.position === 'above' ? 'before' : 'after');
}
