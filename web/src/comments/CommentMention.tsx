import { createReactInlineContentSpec } from '@blocknote/react';
import { useEffect, useState } from 'react';
import type { Person } from '../api';
import { useT } from '../i18n';
import { DateMention } from '../editor/blocks/mention';
import { PageRefLink, usePageRef } from '../editor/blocks/page-ref';
import { peopleList } from '../editor/mention-menus';
import { currentUser } from '../me';

// A mention inside a comment, masked for the reader: the comment's body is the same for everyone
// who opens the thread, but a reader sees only what they may see. A person they cannot list
// (GET /api/users answers exactly those) shows as "Erişilemeyen kişi"; a page out of their tree
// as "Erişilemeyen sayfa" (PageRefLink). Until the people list or the tree arrives, the mention
// shows "@…", never the stored name or title.

/** The last people list read, and whose it was, so a mention drawn again does not flash "@…" (another account starts over: review M6). */
let known: { reader: string; ids: ReadonlySet<string> } | null = null;

/** The ids of the people this reader may list (mention-menus.tsx reads the list at most once a minute). */
function usePeopleIds(): ReadonlySet<string> | null {
  const reader = currentUser()?.id ?? '';
  const [ids, setIds] = useState(known?.reader === reader ? known.ids : null);
  useEffect(() => {
    let live = true;
    void peopleList().then((list: Person[]) => {
      known = { reader, ids: new Set(list.map((p) => p.id)) };
      if (live) setIds(known.ids);
    });
    return () => {
      live = false;
    };
  }, [reader]);
  return ids;
}

export function PersonMention({ id, label }: { id: string; label: string }) {
  const m = useT();
  const ids = usePeopleIds();
  if (!ids) return <span className="ern-mention ern-mention-user" data-testid="mention" data-state="loading"><span className="ern-mention-at">@</span>…</span>;
  if (!ids.has(id)) {
    return (
      <span className="ern-mention ern-mention-user ern-mention-hidden" data-testid="mention" data-state="missing">
        <span className="ern-mention-at">@</span>
        {m.comments.hiddenPerson}
      </span>
    );
  }
  return (
    <span className="ern-mention ern-mention-user" data-testid="mention">
      <span className="ern-mention-at">@</span>
      {label}
    </span>
  );
}

export function PageMention({ id, label }: { id: string; label: string }) {
  const view = usePageRef(id, label);
  // No stored title before the tree says this reader may see the page.
  if (view.kind === 'loading') return <span className="ern-mention ern-mention-page" data-testid="mention" data-state="loading">@…</span>;
  return <PageRefLink pageId={id} label={label} className="ern-mention ern-mention-page" iconSize={14} testId="mention" />;
}

export const commentMention = createReactInlineContentSpec(
  { type: 'mention', propSchema: { kind: { default: 'user' }, id: { default: '' }, date: { default: '' }, label: { default: '' } }, content: 'none' },
  {
    render: ({ inlineContent }) => {
      const { kind, id, date, label } = inlineContent.props;
      if (kind === 'page') return <PageMention id={id} label={label} />;
      if (kind === 'date') return <DateMention date={date} />;
      return <PersonMention id={id} label={label} />;
    },
  },
);
