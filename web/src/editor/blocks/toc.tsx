import { createReactBlockSpec, useEditorChange } from '@blocknote/react';
import { useState } from 'react';
import { useT } from '../../i18n';
import { tocEntries, type TocEntry } from './logic';

// "İçindekiler" (parity 2.6): the H1–H3 of the live document, indented by level; a click
// scrolls to that heading. It follows every edit, by anyone in the room.

type EditorLike = { document: Parameters<typeof tocEntries>[0]; domElement?: HTMLElement | undefined };

const same = (a: TocEntry[], b: TocEntry[]) => a.length === b.length && a.every((e, i) => e.id === b[i]!.id && e.level === b[i]!.level && e.text === b[i]!.text);

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Scrolls the editor to a block (the heading's own element, so a sticky top bar does not hide it). */
export function scrollToBlock(editor: EditorLike, id: string) {
  const el = editor.domElement?.querySelector<HTMLElement>(`[data-node-type="blockContainer"][data-id="${CSS.escape(id)}"]`);
  el?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
}

function Toc({ editor }: { editor: EditorLike }) {
  const m = useT();
  const [entries, setEntries] = useState(() => tocEntries(editor.document));
  useEditorChange(() => {
    const next = tocEntries(editor.document);
    setEntries((prev) => (same(prev, next) ? prev : next));
  }, editor as never);
  if (entries.length === 0) return <p className="ern-toc-empty">{m.editor.tocEmpty}</p>;
  return (
    <nav className="ern-toc" aria-label={m.editor.toc} data-testid="toc-block">
      {entries.map((e) => (
        <button key={e.id} type="button" className={`ern-toc-item ern-toc-level-${e.level}`} onClick={() => scrollToBlock(editor, e.id)}>
          {e.text || m.editor.untitledHeading}
        </button>
      ))}
    </nav>
  );
}

export const toc = createReactBlockSpec(
  { type: 'toc', propSchema: {}, content: 'none' },
  { render: ({ editor }) => <div className="ern-toc-block" contentEditable={false}><Toc editor={editor as unknown as EditorLike} /></div> },
)();
