import { blocksToMarkdown, readBlocks } from '@ernation/shared';
import { History } from 'lucide-react';
import { useEffect, useState } from 'react';
import * as Y from 'yjs';
import { useT } from '../i18n';
import { useRecoveryCopy } from '../page/unsynced';
import { Modal } from '../ui/Modal';
import { discardRecoveryCopy, readRecoveryCopy } from './live-rooms';
import '../comments/feedback.css';

// An old device copy kept for recovery (P6-R80): offline edits an older editor wrote and never sent.
// It is never merged into the room. The page says so (LegacyCopyNotice); the view renders the copy
// read-only from its own Y.Doc, which no provider or room ever sees, as selectable Markdown text, so
// the person can re-apply the edits by hand. "Sil" deletes the copy and clears the page's mark.

/** The copy's text: its blocks as Markdown, or (a structure the block reader refuses) every text run in order. */
function copyText(updates: Uint8Array[]): string {
  const doc = new Y.Doc();
  try {
    doc.transact(() => updates.forEach((u) => Y.applyUpdate(doc, u)));
    try {
      return blocksToMarkdown(readBlocks(doc));
    } catch {
      const out: string[] = [];
      const walk = (el: Y.XmlFragment | Y.XmlElement) => {
        for (const c of el.toArray()) {
          if (c instanceof Y.XmlText) out.push(c.toString().replace(/<[^>]*>/g, ''));
          else if (c instanceof Y.XmlElement) walk(c);
        }
      };
      walk(doc.getXmlFragment('blocknote'));
      return out.filter(Boolean).join('\n\n');
    }
  } finally {
    doc.destroy();
  }
}

export function LegacyCopyView({ pageId, name, onClose }: { pageId: string; name: string; onClose: () => void }) {
  const m = useT();
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    readRecoveryCopy(name).then(
      (updates) => live && setText(copyText(updates)),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [name]);
  const remove = async () => {
    setBusy(true);
    try {
      await discardRecoveryCopy(pageId);
    } finally {
      setBusy(false);
    }
    onClose();
  };
  return (
    <Modal label={m.editor.legacyTitle} onClose={onClose} className="legacy-copy-modal">
      <div className="modal-body">
        <p className="modal-text">{m.editor.legacyHelp}</p>
        {failed || (text !== null && text.trim() === '') ? (
          <p className="modal-text" role="status">{m.editor.legacyEmpty}</p>
        ) : (
          <pre className="legacy-copy-text" data-testid="legacy-copy-text" tabIndex={0} aria-label={m.editor.legacyTitle}>
            {text ?? ''}
          </pre>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary-button small" onClick={onClose}>
            {m.editor.legacyClose}
          </button>
          <button type="button" className="primary-button small ern-danger" data-testid="legacy-copy-delete" disabled={busy} aria-busy={busy} onClick={() => void remove()}>
            {m.editor.legacyDelete}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** The line above the page body while an old copy of this page waits for recovery. */
export function LegacyCopyNotice({ pageId }: { pageId: string }) {
  const m = useT();
  const name = useRecoveryCopy(pageId);
  const [open, setOpen] = useState(false);
  if (!name) return null;
  return (
    <>
      <div className="editor-banner" role="status" data-testid="legacy-copy-notice">
        <History size={16} aria-hidden />
        <span>{m.editor.legacyNotice}</span>
        <button type="button" className="lock-button" data-testid="legacy-copy-review" onClick={() => setOpen(true)}>
          {m.editor.legacyReview}
        </button>
      </div>
      {open && <LegacyCopyView pageId={pageId} name={name} onClose={() => setOpen(false)} />}
    </>
  );
}
