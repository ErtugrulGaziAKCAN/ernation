import { useSyncExternalStore } from 'react';
import { useT } from '../i18n';
import { Modal } from '../ui/Modal';
import './feedback.css';

// What the comments say back (Plan 6 Task 4, fix round 1): a polite live region that announces a
// posted, deleted, resolved or re-opened comment (I6), and the app's own confirm window for
// deleting a comment or a whole thread ("Sil" / "Vazgeç", in the interface language; I5). Both are
// drawn once, by the app shell (CommentFeedback), for every editor mounted (a page and a peeked
// row's at once: one window, one announcement; round 2 N1), and called from anywhere in the
// comments code.

type Ask = { question: string; resolve: (yes: boolean) => void };

let said = '';
let ask: Ask | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of [...listeners]) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Says `text` in the live region (the same text again is said again). */
export function announce(text: string): void {
  // A changed node is read again: a zero-width joiner alternates so a repeat is a change.
  said = said === text ? `${text}​` : text;
  emit();
}

/** Asks `question` in the app's confirm window; true when the person chose "Sil". */
export function confirmDelete(question: string): Promise<boolean> {
  ask?.resolve(false);
  return new Promise((resolve) => {
    ask = { question, resolve };
    emit();
  });
}

function answer(yes: boolean) {
  const a = ask;
  ask = null;
  emit();
  a?.resolve(yes);
}

/** The live region and the confirm window: rendered once, by the shell. */
export function CommentFeedback() {
  const m = useT();
  const text = useSyncExternalStore(subscribe, () => said, () => said);
  const open = useSyncExternalStore(subscribe, () => ask, () => ask);
  return (
    <>
      <div className="ern-sr-only" role="status" aria-live="polite" data-testid="comment-live">
        {text}
      </div>
      {open && (
        <Modal label={open.question} onClose={() => answer(false)} className="narrow">
          <div className="modal-body" data-testid="comment-confirm">
            <p className="modal-text">{open.question}</p>
            <div className="modal-actions">
              <button type="button" className="secondary-button" onClick={() => answer(false)}>
                {m.comments.keep}
              </button>
              <button type="button" className="primary-button ern-danger" onClick={() => answer(true)}>
                {m.comments.delete}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
