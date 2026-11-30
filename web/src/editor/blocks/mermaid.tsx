import { createReactBlockSpec } from '@blocknote/react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { useResolvedTheme } from '../../theme';
import { keepPressFromEditor } from './page-ref';
import { SourcePopup } from './source-popup';

// Mermaid diagrams (parity 2.6): the `source` prop drawn as a diagram. Mermaid is large, so it
// loads in its own chunk the first time a diagram is drawn. Mermaid runs with securityLevel
// "strict" (no HTML labels, no click handlers; its output goes through DOMPurify). A source
// it cannot parse shows "Diyagram çizilemedi" with the source. A click opens the source popup.

type MermaidApi = typeof import('mermaid').default;
let loading: Promise<MermaidApi> | null = null;
const loadMermaid = () => (loading ??= import('mermaid').then((mod) => mod.default));

let seq = 0;
let queue: Promise<unknown> = Promise.resolve();

/** Draws one diagram (one at a time: mermaid keeps global state while it renders). */
export function drawMermaid(source: string, theme: 'light' | 'dark'): Promise<{ svg: string } | { error: string }> {
  const run = async () => {
    const mermaid = await loadMermaid();
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: theme === 'dark' ? 'dark' : 'neutral', fontFamily: 'inherit' });
    try {
      await mermaid.parse(source);
      const { svg } = await mermaid.render(`ern-mermaid-${++seq}`, source);
      return { svg };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

function Mermaid({ source, editable, onChange }: { source: string; editable: () => boolean; onChange: (v: string) => void }) {
  const m = useT();
  const theme = useResolvedTheme();
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? source;
  const [out, setOut] = useState<{ for: string; svg?: string; error?: string } | null>(null);
  useEffect(() => {
    if (!shown.trim()) return setOut(null);
    let live = true;
    const t = setTimeout(() => {
      void drawMermaid(shown, theme).then((r) => live && setOut({ for: shown, ...r }));
    }, draft === null ? 0 : 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [shown, theme, draft]);
  const failed = out?.error !== undefined && out.for === shown;
  return (
    <div
      ref={ref}
      className="ern-mermaid"
      contentEditable={false}
      data-testid="mermaid"
      data-state={!shown.trim() ? 'empty' : failed ? 'error' : out?.svg ? 'drawn' : 'loading'}
      role="button"
      tabIndex={-1}
      aria-label={m.editor.mermaidEdit}
      onMouseDownCapture={(e) => editable() && keepPressFromEditor(e)}
      onClick={(e) => {
        if (!editable()) return;
        e.preventDefault();
        setOpen(true);
      }}
    >
      {!shown.trim() ? (
        <span className="ern-equation-empty">{m.editor.mermaidEmpty}</span>
      ) : failed ? (
        <div className="ern-mermaid-invalid" data-testid="mermaid-error">
          <span className="ern-equation-error-text">{m.editor.mermaidInvalid}</span>
          <pre className="ern-mermaid-source">{shown}</pre>
        </div>
      ) : out?.svg ? (
        <div className="ern-mermaid-svg" dangerouslySetInnerHTML={{ __html: out.svg }} />
      ) : (
        <pre className="ern-mermaid-source ern-mermaid-pending">{shown}</pre>
      )}
      {open && ref.current && (
        <SourcePopup
          anchor={ref.current}
          value={source}
          label={m.editor.mermaidSource}
          placeholder={m.editor.mermaidPlaceholder}
          error={failed ? m.editor.mermaidInvalid : null}
          onChange={(v) => {
            setDraft(v);
            onChange(v);
          }}
          onClose={(v) => {
            setOpen(false);
            setDraft(null);
            onChange(v);
          }}
        />
      )}
    </div>
  );
}

export const mermaid = createReactBlockSpec(
  { type: 'mermaid', propSchema: { source: { default: '' } }, content: 'none' },
  {
    render: ({ block, editor }) => (
      <Mermaid
        source={block.props.source}
        editable={() => editor.isEditable}
        onChange={(source) => {
          if (editor.isEditable && editor.getBlock(block.id)?.props.source !== source) editor.updateBlock(block.id, { props: { source } });
        }}
      />
    ),
  },
)();
