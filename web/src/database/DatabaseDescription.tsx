import { inlineText, type InlineContent } from '@ernation/shared';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../api';
import { errorText, useT } from '../i18n';
import { PreviewInline } from './board/Card';
import './board/board.css';

// A database's description under its title (P7-R78; Notion: "Açıklama ekle"). Every reader sees
// it (a page mention from the tree, one they cannot see as "Erişilemeyen sayfa": the server sends
// it without id or title); anyone with edit access edits it in place. The field edits its text,
// as a rich_text cell does (TextCell): leaving it unchanged writes nothing, so formatting and
// mentions stay until the text itself is changed. Enter saves, Shift+Enter starts a line, Escape
// cancels; a blank text removes it (PATCH /api/pages/:id { description }).

/** What typed `text` writes over `before`: undefined when unchanged, null when blank, else one text run. */
export function descriptionWrite(before: readonly InlineContent[] | null | undefined, text: string): InlineContent[] | null | undefined {
  const blank = text.trim() === '';
  const had = inlineText(before ?? []);
  if (blank) return had.trim() === '' ? undefined : null;
  if (text === had) return undefined;
  return [{ type: 'text', text, styles: {} }];
}

export function DatabaseDescription({ db, value, canEdit }: { db: string; value: InlineContent[] | null | undefined; canEdit: boolean }) {
  const m = useT();
  const d = m.database.description;
  const [shown, setShown] = useState<InlineContent[] | null>(value ?? null);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);
  // A newer read of the database (another tab, a refresh) replaces what is shown, unless it is being edited.
  useEffect(() => {
    if (draft === null) setShown(value ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const edit = () => {
    if (!canEdit) return;
    setError(null);
    setDraft(inlineText(shown ?? []));
  };
  const save = async () => {
    if (draft === null || saving.current) return;
    const next = descriptionWrite(shown, draft);
    if (next === undefined) return setDraft(null);
    saving.current = true;
    try {
      await api.patchPage(db, { description: next });
      setShown(next);
      setDraft(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      saving.current = false;
    }
  };

  if (draft !== null) {
    return (
      <div className="db-description-edit">
        <textarea
          className="text-input db-description-input"
          data-testid="db-description-input"
          aria-label={d.label}
          placeholder={d.placeholder}
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          rows={Math.min(8, Math.max(1, draft.split('\n').length))}
          value={draft}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onBlur={() => void save()}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              setError(null);
              setDraft(null);
            } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void save();
            }
          }}
        />
        {error && (
          <p className="form-error db-menu-error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }
  if (!shown || shown.length === 0) {
    return canEdit ? (
      <button type="button" className="db-description-add" data-testid="db-description-add" onClick={edit}>
        {d.add}
      </button>
    ) : null;
  }
  return (
    <div
      className={`db-description${canEdit ? ' editable' : ''}`}
      data-testid="db-description"
      {...(canEdit
        ? {
            role: 'button',
            tabIndex: 0,
            'aria-label': d.edit,
            onClick: edit,
            onKeyDown: (e: KeyboardEvent) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                edit();
              }
            },
          }
        : {})}
    >
      <PreviewInline items={shown as never} />
    </div>
  );
}
