// The file addresses a body holds: the `url` of its media blocks, children included, and the same
// inside every button's template (Plan 6 Tasks 9 and 11). The duplicate scan, export and a button's
// "insert" all list files through this.
import type { Block } from './types';
import { buttonTemplate } from './button';

const MEDIA: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'file', 'pdf']);

/** Every file address of `blocks`, once each, in document order. Reads untrusted bodies: a block
 * without props or children is skipped, never thrown on. */
export function fileRefs(blocks: Block[]): string[] {
  const seen = new Set<string>();
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const b of list as Block[]) {
      if (!b || typeof b !== 'object') continue;
      const url = b.props?.url;
      if (MEDIA.has(b.type) && typeof url === 'string' && url !== '') seen.add(url);
      if (b.type === 'button') walk(buttonTemplate(b));
      walk(b.children);
    }
  };
  walk(blocks);
  return [...seen];
}
