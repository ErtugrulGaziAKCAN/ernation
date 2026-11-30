import { createReactBlockSpec, createReactInlineContentSpec } from '@blocknote/react';
import katex from 'katex';
import { useMemo, useState } from 'react';
import { useT } from '../../i18n';
import { SourcePopup, useSourcePreview } from './source-popup';

// Equations (parity 2.6 "Blok denklemi", 2.7 "Satır içi denklem"): LaTeX drawn by KaTeX — a
// block in display mode and an inline equation in the text. The source is the `latex` prop
// (shared/src/blocks BLOCK_SPECS / INLINE_SPECS keep it there, not as editable content), so the
// preview (a click, Enter or Space; Enter on the selected equation) opens its source in a popup
// (SourcePopup); ⌘/Ctrl+Enter closes it. A
// source KaTeX cannot read shows "Geçersiz denklem" and the source itself, which is kept.

type Rendered = { html: string; error: null } | { html: null; error: string };

/** KaTeX's HTML for a source (trust off: no \href, \url or HTML extensions), or its error. */
export function renderLatex(latex: string, displayMode: boolean): Rendered {
  try {
    return {
      html: katex.renderToString(latex, { displayMode, throwOnError: true, trust: false, strict: 'ignore', output: 'html', maxSize: 50, maxExpand: 1000 }),
      error: null,
    };
  } catch (e) {
    return { html: null, error: e instanceof Error ? e.message : String(e) };
  }
}

function Equation(props: { latex: string; editor: { isEditable: boolean }; inline: boolean; onChange: (v: string) => void }) {
  const { latex, editor, inline } = props;
  const m = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const source = draft ?? latex;
  const preview = useSourcePreview(editor, m.editor.equationEdit, source);
  const out = useMemo(() => (source.trim() ? renderLatex(source, !inline) : null), [source, inline]);
  const Tag = inline ? 'span' : 'div';
  const shown =
    out === null ? (
      <span className="ern-equation-empty">{inline ? m.editor.equationEmptyInline : m.editor.equationEmpty}</span>
    ) : out.error !== null ? (
      <Tag className="ern-equation-invalid" data-testid="equation-error">
        <span className="ern-equation-error-text">{m.editor.equationInvalid}</span>
        <code className="ern-equation-source">{source}</code>
      </Tag>
    ) : (
      // KaTeX's HTML only, named by its source (role img): its hidden MathML copy would be a
      // second, clipped text for every equation.
      <Tag className="ern-equation-math" role="img" aria-label={source} dangerouslySetInnerHTML={{ __html: out.html }} />
    );
  return (
    <Tag
      {...preview.props}
      className={inline ? 'ern-inline-equation' : 'ern-equation'}
      contentEditable={false}
      data-testid={inline ? 'inline-equation' : 'equation'}
      data-open={preview.open || undefined}
    >
      {shown}
      {preview.open && preview.anchor.current && (
        <SourcePopup
          anchor={preview.anchor.current}
          value={latex}
          label={m.editor.equationSource}
          placeholder={m.editor.equationPlaceholder}
          error={out && out.error !== null ? m.editor.equationInvalid : null}
          onChange={(v) => {
            // The preview follows every change; a block equation also stores it at once, an
            // inline one (replaced as a whole node on each update) when the popup closes.
            setDraft(v);
            if (!inline) props.onChange(v);
          }}
          onClose={(v) => {
            preview.close();
            setDraft(null);
            if (v !== latex) props.onChange(v);
          }}
        />
      )}
    </Tag>
  );
}

export const equation = createReactBlockSpec(
  { type: 'equation', propSchema: { latex: { default: '' } }, content: 'none' },
  {
    render: ({ block, editor }) => (
      <Equation
        latex={block.props.latex}
        inline={false}
        editor={editor}
        onChange={(latex) => {
          if (editor.isEditable && editor.getBlock(block.id)?.props.latex !== latex) editor.updateBlock(block.id, { props: { latex } });
        }}
      />
    ),
  },
)();

export const inlineEquation = createReactInlineContentSpec(
  { type: 'inlineEquation', propSchema: { latex: { default: '' } }, content: 'none' },
  {
    render: ({ inlineContent, updateInlineContent, editor }) => (
      <Equation
        latex={inlineContent.props.latex}
        inline
        editor={editor}
        onChange={(latex) => {
          if (editor.isEditable) updateInlineContent({ type: 'inlineEquation', props: { latex } });
        }}
      />
    ),
  },
);
