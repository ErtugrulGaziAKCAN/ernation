import { BlockNoteSchema, createHeadingBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs, type PropSchema } from '@blocknote/core';
import { withMultiColumn } from '@blocknote/xl-multi-column';
import { breadcrumb } from './blocks/breadcrumb';
import { callout } from './blocks/callout';
import { createCodeBlock } from './blocks/code';
import { equation, inlineEquation } from './blocks/equation';
import { mention } from './blocks/mention';
import { mermaid } from './blocks/mermaid';
import { pageLink } from './blocks/page-link';
import { subpage } from './blocks/subpage';
import { toc } from './blocks/toc';
import { notionQuote } from './markdown-rules';
import { bookmark, pdf } from './placeholders';

// The editor's block schema: BlockNote's default blocks with toggle headings (parity 2.6
// "Açılır başlık"), columns (`columnList` / `column`), our code block (blocks/code.ts) and our
// blocks: callout, equation, mermaid, table of contents, breadcrumb, page link, subpage, and
// the inline mention and equation. Every type and prop of shared/src/blocks (BLOCK_SPECS,
// INLINE_SPECS), which the room and the converters read, is declared with the model's default
// (web/test/editor-schema.test.ts): what the schema lacks, y-prosemirror would delete from the
// page. PDF and bookmark are still plain stand-ins (placeholders.ts) until Task 9.

/** The dictionary key (dictionary.ts) of the to-do checkbox's accessible name. */
export const TODO_LABEL_KEY = 'ern_todo_checkbox';

/**
 * The to-do block as BlockNote draws it, with a name on its checkbox (BlockNote's has none, a
 * WCAG failure): "Yapılacak" / "To-do", from the editor's dictionary.
 */
function labelledCheckList(): typeof defaultBlockSpecs.checkListItem {
  const base = defaultBlockSpecs.checkListItem;
  type Render = NonNullable<typeof base.implementation.render>;
  const render = base.implementation.render as Render;
  return {
    ...base,
    implementation: {
      ...base.implementation,
      render(this: ThisParameterType<Render>, block, editor) {
        const out = render.call(this, block, editor);
        const label = (editor.dictionary as Record<string, unknown>)[TODO_LABEL_KEY];
        const box = (out.dom as HTMLElement).querySelector?.('input[type="checkbox"]');
        if (box && typeof label === 'string') box.setAttribute('aria-label', label);
        return out;
      },
    },
  };
}

/** A BlockNote spec with props of our model it does not declare (kept, not yet shown). */
function withProps<S extends { config: { propSchema: PropSchema } }>(spec: S, extra: PropSchema): S {
  return { ...spec, config: { ...spec.config, propSchema: { ...spec.config.propSchema, ...extra } } };
}

const MEDIA_EXTRA = { textAlignment: { default: 'left', values: ['left', 'center', 'right', 'justify'] }, showPreview: { default: true } } as const;

export const editorSchema = withMultiColumn(
  BlockNoteSchema.create({
    blockSpecs: {
      ...defaultBlockSpecs,
      checkListItem: labelledCheckList(),
      quote: notionQuote(),
      heading: createHeadingBlockSpec({ allowToggleHeadings: true }),
      codeBlock: createCodeBlock(),
      image: withProps(defaultBlockSpecs.image, { alt: { default: '' }, link: { default: '' } }),
      audio: withProps(defaultBlockSpecs.audio, { textAlignment: MEDIA_EXTRA.textAlignment }),
      file: withProps(defaultBlockSpecs.file, MEDIA_EXTRA),
      pdf,
      bookmark,
      callout,
      equation,
      mermaid,
      toc,
      breadcrumb,
      pageLink,
      subpage,
    },
    inlineContentSpecs: { ...defaultInlineContentSpecs, mention, inlineEquation },
  }),
);

export type EditorSchema = typeof editorSchema;
