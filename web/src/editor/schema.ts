import { BlockNoteSchema, createCodeBlockSpec, createHeadingBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs, type PropSchema } from '@blocknote/core';
import { codeBlockOptions } from '@blocknote/code-block';
import { withMultiColumn } from '@blocknote/xl-multi-column';
import { bookmark, breadcrumb, callout, equation, inlineEquation, mention, mermaid, pageLink, pdf, subpage, toc } from './placeholders';

// The editor's block schema: BlockNote's default blocks with toggle headings (parity 2.6
// "Açılır başlık"), columns (`columnList` / `column`) and the code block with the languages
// of @blocknote/code-block. Every type and prop of shared/src/blocks (BLOCK_SPECS, INLINE_SPECS),
// which the room and the converters read, is declared (web/test/editor-schema.test.ts): what the
// schema lacks, y-prosemirror would delete from the page. Our types not in BlockNote are plain
// stand-ins (placeholders.ts) until Task 6 adds the real blocks and inline content.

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

const LANGUAGES = codeBlockOptions.supportedLanguages as Record<string, { name: string; aliases?: string[] }>;

/** A fence's language as the picker knows it: its key, the key one of its aliases names, else plain text. */
export function knownLanguage(language: string): string {
  if (Object.hasOwn(LANGUAGES, language)) return language;
  const lower = language.toLowerCase();
  return Object.entries(LANGUAGES).find(([key, l]) => key === lower || l.aliases?.includes(lower))?.[0] ?? 'text';
}

/**
 * The code block with the model's `wrap` and `caption` and its default language (`text`). BlockNote
 * throws while drawing a language its picker does not list (and y-prosemirror then deletes the
 * block): an unknown fence (`js`, anything an AI writes) is drawn as its known name or plain
 * text, and the stored value is kept until someone picks another.
 */
function tolerantCodeBlock() {
  const base = withProps(createCodeBlockSpec({ ...codeBlockOptions, defaultLanguage: 'text' }), { wrap: { default: false }, caption: { default: '' } });
  type Render = NonNullable<typeof base.implementation.render>;
  const render = base.implementation.render as Render;
  return {
    ...base,
    implementation: {
      ...base.implementation,
      render(this: ThisParameterType<Render>, block, editor) {
        const language = knownLanguage(String(block.props.language));
        return render.call(this, language === block.props.language ? block : { ...block, props: { ...block.props, language } }, editor);
      },
    },
  } as typeof base;
}

const MEDIA_EXTRA = { textAlignment: { default: 'left', values: ['left', 'center', 'right', 'justify'] }, showPreview: { default: true } } as const;

export const editorSchema = withMultiColumn(
  BlockNoteSchema.create({
    blockSpecs: {
      ...defaultBlockSpecs,
      checkListItem: labelledCheckList(),
      heading: createHeadingBlockSpec({ allowToggleHeadings: true }),
      codeBlock: tolerantCodeBlock(),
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
