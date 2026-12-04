import { editInline, inlineText, isScriptUrl, type InlineContent } from '@ernation/shared';
import { Pencil } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { api, ApiError } from '../api';
import { errorText, useT } from '../i18n';
import { navigate } from '../router';
import { PageRefLink } from '../editor/blocks/page-ref';

// A database's description under its title (P7-R78; Notion: "Açıklama ekle"), on its page and
// under an inline database's title (P7-R92 F8). Every reader sees it: a page mention links to the
// page (from the tree), one they cannot see reads "Erişilemeyen sayfa" (the server sends it without
// id or title), a link can be followed. Anyone with edit access edits it in place, as a text cell
// is edited (P7-R92 F4): the field edits its text and `editInline` applies the change, so
// formatting, links and mentions the edit does not touch stay, and the placeholder of a page the
// writer cannot see goes back for the server to restore. Enter saves, Shift+Enter starts a line,
// Escape cancels; a blank text removes it. The save names the schema version this tab read: a
// newer edit elsewhere (sent live, F6) refuses it, the tab reads the database again and says so.

/** What typed `text` writes over `before`: undefined when unchanged, null when blank, else the edited rich text. */
export function descriptionWrite(before: readonly InlineContent[] | null | undefined, text: string): InlineContent[] | null | undefined {
  const had = inlineText((before ?? []) as InlineContent[]);
  if (text.trim() === '') return had.trim() === '' ? undefined : null;
  if (text === had) return undefined;
  const next = editInline(before ?? [], text);
  return next.length ? next : null;
}

/** A description's inline content read-only, its references followable. */
export function DescriptionText({ items }: { items: readonly InlineContent[] }) {
  return (
    <>
      {items.map((it, i) => {
        if (it.type === 'text') return <StyledRun key={i} text={it.text} styles={it.styles} />;
        if (it.type === 'link') return <DescriptionLink key={i} href={it.href} items={it.content} />;
        if (it.type === 'mention') {
          if (it.props.kind === 'page') return <PageRefLink key={i} pageId={it.props.id} label={it.props.label} className="db-description-mention" testId="db-description-mention" iconSize={14} />;
          return <span key={i} className="db-description-mention">@{it.props.label}</span>;
        }
        return <span key={i}>{it.props.latex}</span>;
      })}
    </>
  );
}

function StyledRun({ text, styles }: { text: string; styles: Record<string, unknown> }) {
  const cls = [styles.bold && 'b', styles.italic && 'i', styles.underline && 'u', styles.strike && 's', styles.code && 'c'].filter(Boolean).join(' ');
  return cls ? <span className={`db-description-t ${cls}`}>{text}</span> : <>{text}</>;
}

/** A link of the description: a page of this workspace opens here, any other address in a new tab; a script address is plain text. */
function DescriptionLink({ href, items }: { href: string; items: { text: string; styles: Record<string, unknown> }[] }) {
  const body = items.map((c, i) => <StyledRun key={i} text={c.text} styles={c.styles} />);
  if (isScriptUrl(href)) return <>{body}</>;
  let own: string | null = null;
  try {
    const u = new URL(href, window.location.origin);
    if (u.origin === window.location.origin) own = u.pathname + u.search + u.hash;
  } catch {
    return <>{body}</>;
  }
  const go = (e: MouseEvent) => {
    e.stopPropagation();
    if (own === null || e.metaKey || e.ctrlKey || e.button !== 0) return;
    e.preventDefault();
    navigate(own);
  };
  return (
    <a className="db-description-link" href={href} onClick={go} {...(own === null ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
      {body}
    </a>
  );
}

export function DatabaseDescription(props: {
  db: string;
  value: InlineContent[] | null | undefined;
  canEdit: boolean;
  /** The schema version the tab read: a save names it (F6). */
  schemaVersion?: number;
  /** "Açıklama ekle" when there is none (the database's own page; an inline database shows only one it has). */
  offerAdd?: boolean;
  /** After a save refused as stale: the database is read again. */
  onStale?(): void;
}) {
  const { db, value, canEdit, schemaVersion, offerAdd = true } = props;
  const m = useT();
  const d = m.database.description;
  const [shown, setShown] = useState<InlineContent[] | null>(value ?? null);
  const [version, setVersion] = useState<number | undefined>(schemaVersion);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);
  // A newer read of the database (a live notice, another tab) replaces what is shown, unless it is being edited.
  useEffect(() => {
    if (draft === null) setShown(value ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  useEffect(() => setVersion(schemaVersion), [schemaVersion]);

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
      const r = await api.describeDatabase(db, next, version);
      setShown(r.description);
      setVersion(r.schema_version);
      setDraft(null);
    } catch (e) {
      setError(errorText(e));
      if (e instanceof ApiError && e.code === 'schema_conflict') props.onStale?.();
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
          <p className="form-error db-menu-error" role="alert" data-testid="db-description-error">
            {error}
          </p>
        )}
      </div>
    );
  }
  if (!shown || shown.length === 0) {
    return canEdit && offerAdd ? (
      <button type="button" className="db-description-add" data-testid="db-description-add" onClick={edit}>
        {d.add}
      </button>
    ) : null;
  }
  // A click on a link or a mention follows it; anywhere else edits. The pencil button is the
  // keyboard's way in (no interactive element nests inside another).
  const onClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('a')) return;
    edit();
  };
  return (
    <>
      <div className="db-description-row">
        <div className={`db-description${canEdit ? ' editable' : ''}`} data-testid="db-description" onClick={canEdit ? onClick : undefined}>
          <DescriptionText items={shown} />
        </div>
        {canEdit && (
          <button type="button" className="db-description-edit-button" aria-label={d.edit} title={d.edit} data-testid="db-description-edit" onClick={edit}>
            <Pencil size={14} aria-hidden />
          </button>
        )}
      </div>
      {error && (
        <p className="form-error db-menu-error" role="alert" data-testid="db-description-error">
          {error}
        </p>
      )}
    </>
  );
}
