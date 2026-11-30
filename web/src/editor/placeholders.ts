import { createBlockSpec, createInlineContentSpec, type PropSchema } from '@blocknote/core';

// The block and inline types of the room's model (shared/src/blocks BLOCK_SPECS, INLINE_SPECS)
// that BlockNote does not ship: callout, equation, mermaid, table of contents, breadcrumb, page
// link, subpage, PDF, bookmark, mention and inline equation. Each is declared here with exactly
// the model's props and defaults and drawn as a plain read-only stand-in, so the editor keeps
// them: y-prosemirror deletes from the shared document every element the editor's schema cannot
// build (a subpage block appended for a new child page, a callout an AI wrote). Task 6 replaces
// these with the real blocks (web/src/editor/blocks/*).

/** Dictionary keys (dictionary.ts) for the stand-ins' fixed words. */
export const PLACEHOLDER_KEYS = { toc: 'ern_toc', breadcrumb: 'ern_breadcrumb', untitled: 'ern_untitled' } as const;

type Editorish = { dictionary: Record<string, unknown> };
const word = (editor: Editorish, key: string) => {
  const v = editor.dictionary[key];
  return typeof v === 'string' ? v : '';
};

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

const pageAnchor = (props: Record<string, unknown>, editor: Editorish) => {
  const a = el('a', 'ern-page-ref', String(props.label || '') || word(editor, PLACEHOLDER_KEYS.untitled)) as HTMLAnchorElement;
  if (typeof props.pageId === 'string' && /^[0-9a-f-]{36}$/.test(props.pageId)) a.href = `/p/${props.pageId}`;
  return a;
};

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

export const callout = createBlockSpec(
  { type: 'callout', propSchema: { icon: str('💡'), backgroundColor: str('gray') }, content: 'inline' },
  {
    render(block) {
      const dom = el('div', 'ern-callout');
      const icon = el('span', 'ern-callout-icon', block.props.icon);
      icon.contentEditable = 'false';
      const content = el('div', 'ern-callout-text');
      dom.append(icon, content);
      return { dom, contentDOM: content };
    },
  },
)();

export const equation = noneBlock('equation', { latex: str('') }, (p) => el('code', 'ern-source', String(p.latex)));
export const mermaid = noneBlock('mermaid', { source: str('') }, (p) => el('pre', 'ern-source', String(p.source)));
export const toc = noneBlock('toc', {}, (_p, e) => el('span', 'ern-muted', word(e, PLACEHOLDER_KEYS.toc)));
export const breadcrumb = noneBlock('breadcrumb', {}, (_p, e) => el('span', 'ern-muted', word(e, PLACEHOLDER_KEYS.breadcrumb)));
export const pageLink = noneBlock('pageLink', { pageId: str(''), label: str('') }, pageAnchor);
export const subpage = noneBlock('subpage', { pageId: str(''), label: str('') }, pageAnchor);
export const pdf = noneBlock('pdf', { ...MEDIA, previewWidth: { default: 0 } }, (p) => webLink(p.url, String(p.name || p.caption || '')));
export const bookmark = noneBlock(
  'bookmark',
  { url: str(''), title: str(''), description: str(''), image: str(''), icon: str('') },
  (p) => webLink(p.url, String(p.title || '')),
);

export const mention = createInlineContentSpec(
  { type: 'mention', propSchema: { kind: str('user'), id: str(''), date: str(''), label: str('') }, content: 'none' },
  {
    render(ic) {
      const { kind, date, label } = ic.props;
      return { dom: el('span', `ern-mention ern-mention-${kind === 'page' || kind === 'date' ? kind : 'user'}`, kind === 'date' ? date : `@${label}`) };
    },
  },
);

export const inlineEquation = createInlineContentSpec(
  { type: 'inlineEquation', propSchema: { latex: str('') }, content: 'none' },
  { render: (ic) => ({ dom: el('code', 'ern-source', ic.props.latex) }) },
);
