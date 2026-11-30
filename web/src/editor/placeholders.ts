import { createBlockSpec, type PropSchema } from '@blocknote/core';

// The two block types of the room's model (shared/src/blocks BLOCK_SPECS) that are not drawn
// yet: PDF and bookmark. Each is declared here with exactly the model's props and defaults and
// drawn as a plain read-only stand-in, so the editor keeps them: y-prosemirror deletes from the
// shared document every element the editor's schema cannot build. Task 9 replaces them with
// the real blocks; the other stand-ins became web/src/editor/blocks/*.

type Editorish = { dictionary: Record<string, unknown> };

const el = (tag: string, className: string, text?: string) => {
  const e = document.createElement(tag);
  e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};

const str = (v: string) => ({ default: v });
const MEDIA = {
  backgroundColor: str('default'),
  url: str(''),
  name: str(''),
  caption: str(''),
  textAlignment: { default: 'left', values: ['left', 'center', 'right', 'justify'] },
  showPreview: { default: true },
} as const satisfies PropSchema;

/** A block with no editable content, drawn as one muted line. */
function noneBlock<const T extends string, const P extends PropSchema>(type: T, propSchema: P, line: (props: Record<string, unknown>, editor: Editorish) => HTMLElement) {
  return createBlockSpec(
    { type, propSchema, content: 'none' },
    {
      render(block, editor) {
        const dom = el('div', `ern-placeholder ern-${type}`);
        dom.contentEditable = 'false';
        dom.append(line(block.props as Record<string, unknown>, editor as unknown as Editorish));
        return { dom };
      },
    },
  )();
}

/** A link only for http(s) addresses; anything else stays text. */
const webLink = (url: unknown, text: string) => {
  const safe = typeof url === 'string' && /^https?:\/\//i.test(url);
  const e = el(safe ? 'a' : 'span', 'ern-web-ref', text || String(url ?? ''));
  if (safe) {
    (e as HTMLAnchorElement).href = url;
    (e as HTMLAnchorElement).target = '_blank';
    (e as HTMLAnchorElement).rel = 'noopener noreferrer';
  }
  return e;
};

export const pdf = noneBlock('pdf', { ...MEDIA, previewWidth: { default: 0 } }, (p) => webLink(p.url, String(p.name || p.caption || '')));
export const bookmark = noneBlock(
  'bookmark',
  { url: str(''), title: str(''), description: str(''), image: str(''), icon: str('') },
  (p) => webLink(p.url, String(p.title || '')),
);
