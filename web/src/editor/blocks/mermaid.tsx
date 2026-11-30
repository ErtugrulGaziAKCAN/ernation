import { createReactBlockSpec } from '@blocknote/react';
import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n';
import { useResolvedTheme } from '../../theme';
import { SourcePopup, useSourcePreview } from './source-popup';

// Mermaid diagrams (parity 2.6): the `source` prop drawn as a diagram. Mermaid is large, so it
// loads in its own chunk the first time a diagram is drawn. Mermaid runs with securityLevel
// "strict" (no HTML labels, no click handlers; its output goes through DOMPurify). A source
// it cannot parse shows "Diyagram çizilemedi" with the source. The preview opens the source
// popup like an equation's (click, Enter or Space, Enter on the selected block). After the
// first drawing, a new source (typed here or arriving from someone else) is drawn 250 ms after
// the last change, and a drawing a newer source replaced while it waited is skipped.

type MermaidApi = typeof import('mermaid').default;
let loading: Promise<MermaidApi> | null = null;
const loadMermaid = () => (loading ??= import('mermaid').then((mod) => mod.default));

let seq = 0;
let queue: Promise<unknown> = Promise.resolve();

export type MermaidResult = { svg: string } | { error: string } | { skipped: true };

/**
 * Draws one diagram (one at a time: mermaid keeps global state while it renders). A request
 * whose `isCurrent` says a newer source replaced it while it waited is skipped.
 */
export function drawMermaid(source: string, theme: 'light' | 'dark', isCurrent: () => boolean = () => true): Promise<MermaidResult> {
  const run = async (): Promise<MermaidResult> => {
    if (!isCurrent()) return { skipped: true };
    const mermaid = await loadMermaid();
    if (!isCurrent()) return { skipped: true };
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

/** Changes after the first drawing (typing here, or someone else's edits) wait this long. */
const REDRAW_MS = 250;

function Mermaid(props: { source: string; editor: { isEditable: boolean }; onChange: (v: string) => void }) {
  const { source, editor } = props;
  const m = useT();
  const theme = useResolvedTheme();
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? source;
  const preview = useSourcePreview(editor, m.editor.mermaidEdit, '');
  const [out, setOut] = useState<{ for: string; svg?: string; error?: string } | null>(null);
  const request = useRef(0);
  const drawnOnce = useRef(false);
  useEffect(() => {
    const id = ++request.current;
    if (!shown.trim()) {
      setOut(null);
      return;
    }
    const t = setTimeout(
      () => {
        void drawMermaid(shown, theme, () => request.current === id).then((r) => {
          if (request.current !== id || 'skipped' in r) return;
          drawnOnce.current = true;
          setOut({ for: shown, ...r });
        });
      },
      drawnOnce.current ? REDRAW_MS : 0,
    );
    return () => clearTimeout(t);
  }, [shown, theme]);
  const failed = out?.error !== undefined && out.for === shown;
  return (
    <div
      {...preview.props}
      className="ern-mermaid"
      contentEditable={false}
      data-testid="mermaid"
      data-open={preview.open || undefined}
      data-state={!shown.trim() ? 'empty' : failed ? 'error' : out?.svg ? 'drawn' : 'loading'}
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
      {preview.open && preview.anchor.current && (
        <SourcePopup
          anchor={preview.anchor.current}
          value={source}
          label={m.editor.mermaidSource}
          placeholder={m.editor.mermaidPlaceholder}
          error={failed ? m.editor.mermaidInvalid : null}
          onChange={(v) => {
            setDraft(v);
            props.onChange(v);
          }}
          onClose={(v) => {
            preview.close();
            setDraft(null);
            props.onChange(v);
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
        editor={editor}
        onChange={(source) => {
          if (editor.isEditable && editor.getBlock(block.id)?.props.source !== source) editor.updateBlock(block.id, { props: { source } });
        }}
      />
    ),
  },
)();
