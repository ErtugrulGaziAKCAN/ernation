import { createReactBlockSpec, createReactInlineContentSpec } from '@blocknote/react';
import katex from 'katex';
import { useMemo, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { keepPressFromEditor } from './page-ref';
import { SourcePopup } from './source-popup';

// Equations (parity 2.6 "Blok denklemi", 2.7 "Satır içi denklem"): LaTeX drawn by KaTeX — a
// block in display mode and an inline equation in the text. The source is the `latex` prop
// (shared/src/blocks BLOCK_SPECS / INLINE_SPECS keep it there, not as editable content), so a
// click on the preview opens its source in a popup (SourcePopup); ⌘/Ctrl+Enter closes it. A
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

function Equation({ latex, editable, onChange, inline }: { latex: string; editable: () => boolean; onChange: (v: string, final: boolean) => void; inline: boolean }) {
  const m = useT();
  const ref = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const source = draft ?? latex;
  const out = useMemo(() => (source.trim() ? renderLatex(source, !inline) : null), [source, inline]);
  const Tag = inline ? 'span' : 'div';
  const preview =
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
      ref={ref as never}
      className={inline ? 'ern-inline-equation' : 'ern-equation'}
      contentEditable={false}
      data-testid={inline ? 'inline-equation' : 'equation'}
      data-open={open || undefined}
      role="button"
      tabIndex={-1}
      aria-label={m.editor.equationEdit}
      onMouseDownCapture={(e) => editable() && keepPressFromEditor(e)}
      onClick={(e) => {
        if (!editable()) return;
        e.preventDefault();
        setOpen(true);
      }}
    >
      {preview}
      {open && ref.current && (
        <SourcePopup
          anchor={ref.current}
          value={latex}
          label={m.editor.equationSource}
          placeholder={m.editor.equationPlaceholder}
          error={out && out.error !== null ? m.editor.equationInvalid : null}
          commitOnClose={inline}
          onChange={(v) => {
            setDraft(v);
            onChange(v, false);
          }}
          onClose={(v) => {
            setOpen(false);
            setDraft(null);
            if (inline ? v !== latex : true) onChange(v, true);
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
        editable={() => editor.isEditable}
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
        editable={() => editor.isEditable}
        onChange={(latex, final) => {
          if (final && editor.isEditable) updateInlineContent({ type: 'inlineEquation', props: { latex } });
        }}
      />
    ),
  },
);
