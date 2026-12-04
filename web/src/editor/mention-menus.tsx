import { normalizeForSearch } from '@ernation/shared';
import { SuggestionMenuController, useBlockNoteEditor, type SuggestionMenuProps } from '@blocknote/react';
import { Calendar, CalendarDays, FileText } from 'lucide-react';
import { useMemo } from 'react';
import { api, type Person, type TreePage } from '../api';
import { currentUser } from '../me';
import { useT, type Messages } from '../i18n';
import { en } from '../i18n/en';
import { tr } from '../i18n/tr';
import { treeModel } from '../shell/tree-store';
import { Avatar } from '../ui/Avatar';
import { editorHost, type AnyEditor } from './actions';
import { SUGGESTION_LAYER, SuggestionList, type MenuEntry } from './SlashMenu';
import { PageIcon } from '../page/PageIcon';

// The "@" and "[[" menus (parity 2.7 "`[[` ile sayfa bağlantısı", 2.8 "`@` menüsü"): "@"
// lists people (GET /api/users; pending accounts are left out by the server), pages from the
// tree and dates ("Bugün", "Yarın", a date picker); "[[" searches pages only. Both filter in the
// browser, folded with normalizeForSearch, and insert a mention (a person, a page, a date).
// Reminders are Aşama 2; mention notifications come with Plan 6.

const PEOPLE_TTL = 60_000;
let people: { at: number; reader: string; list: Promise<Person[]> } | null = null;

/** The people list (GET /api/users: the people this reader may list), fetched at most once a minute, and again for another account. */
export function peopleList(): Promise<Person[]> {
  const reader = currentUser()?.id ?? '';
  if (!people || people.reader !== reader || Date.now() - people.at > PEOPLE_TTL) {
    const list = api.users().catch(() => {
      people = null;
      return [] as Person[];
    });
    people = { at: Date.now(), reader, list };
  }
  return people.list;
}

/** A `YYYY-MM-DD` date `days` from today, in local time. */
export function isoDay(days = 0, from = new Date()): string {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const matches = (q: string, ...texts: string[]) => !q || texts.some((t) => normalizeForSearch(t).includes(q));

/** Pages of the tree a person can open (database rows left out), matching the query. */
function pagesFor(q: string, limit: number): TreePage[] {
  const model = treeModel();
  if (!model) return [];
  const out: TreePage[] = [];
  for (const p of model.byId.values()) {
    if (p.kind === 'row') continue;
    if (matches(q, p.title)) out.push(p);
    if (out.length >= limit) break;
  }
  return out;
}

const insertMention = (editor: AnyEditor, props: Record<string, string>) =>
  editor.insertInlineContent([{ type: 'mention', props }, ' '] as never);

function pageEntry(editor: AnyEditor, m: Messages, p: TreePage, heading?: string): MenuEntry {
  return {
    id: `page:${p.id}`,
    title: p.title || m.untitled,
    heading,
    icon: <PageIcon icon={p.icon} size={20} emojiClass="ern-menu-emoji" fallback={<FileText size={20} strokeWidth={1.6} aria-hidden />} />,
    // A page mention keeps the page's id only (P5b-R45).
    run: () => insertMention(editor, { kind: 'page', id: p.id, label: '' }),
  };
}

/** The "@" rows: people, pages, dates (each group under its heading); in a comment people and pages only. */
async function atEntries(editor: AnyEditor, m: Messages, query: string, withDates = true): Promise<MenuEntry[]> {
  const q = normalizeForSearch(query.trim());
  const out: MenuEntry[] = [];
  // Names that start with the query first ("üye" → "Üye Kişi" before "Yeni Üye Kişi").
  const starts = (p: Person) => (normalizeForSearch(p.name).startsWith(q) ? 0 : 1);
  const found = (await peopleList())
    .filter((p) => matches(q, p.name, p.email))
    .sort((a, b) => starts(a) - starts(b))
    .slice(0, 6);
  found.forEach((p, i) =>
    out.push({
      id: `user:${p.id}`,
      title: p.name,
      heading: i === 0 ? m.editor.mention.people : undefined,
      icon: <Avatar id={p.id} name={p.name} emoji={p.avatar} small />,
      run: () => insertMention(editor, { kind: 'user', id: p.id, label: p.name }),
    }),
  );
  pagesFor(q, 6).forEach((p, i) => out.push(pageEntry(editor, m, p, i === 0 ? m.editor.mention.pages : undefined)));
  if (!withDates) return out;
  const t = m.editor.mention;
  const dates = [
    { id: 'today', title: t.today, date: isoDay(0), aliases: tr_en('today') },
    { id: 'tomorrow', title: t.tomorrow, date: isoDay(1), aliases: tr_en('tomorrow') },
  ].filter((d) => matches(q, d.title, ...d.aliases));
  dates.forEach((d, i) =>
    out.push({
      id: `date:${d.id}`,
      title: d.title,
      heading: i === 0 ? t.dates : undefined,
      icon: <Calendar size={20} strokeWidth={1.6} aria-hidden />,
      run: () => insertMention(editor, { kind: 'date', date: d.date }),
    }),
  );
  if (matches(q, t.pickDate, t.dateTitle, ...tr_en('pickDate'), ...tr_en('dateTitle'))) {
    out.push({
      id: 'date:pick',
      title: t.pickDate,
      subtitle: t.pickDateHint,
      heading: dates.length ? undefined : t.dates,
      icon: <CalendarDays size={20} strokeWidth={1.6} aria-hidden />,
      run: () => editorHost(editor)?.openDatePicker(),
    });
  }
  return out;
}

/** A mention text in both languages, so "@today" finds "Bugün" in a Turkish interface too. */
function tr_en(key: 'today' | 'tomorrow' | 'pickDate' | 'dateTitle'): string[] {
  return [tr.editor.mention[key], en.editor.mention[key]];
}

/** The "[[" rows: pages only. */
function pageLinkEntries(editor: AnyEditor, m: Messages, query: string): MenuEntry[] {
  const q = normalizeForSearch(query.trim());
  return pagesFor(q, 12).map((p, i) => pageEntry(editor, m, p, i === 0 ? m.editor.mention.linkToPage : undefined));
}

/**
 * The page body's "@" and "[[" menus; `comment`: the comment editors' "@" menu (Plan 6 Task 4),
 * people and pages only (a mention of a person notifies them; comments/CommentEditor.tsx).
 */
export function MentionMenus({ comment = false }: { comment?: boolean }) {
  const editor = useBlockNoteEditor() as unknown as AnyEditor;
  const m = useT();
  const List = useMemo(
    () =>
      function MentionList(props: SuggestionMenuProps<MenuEntry>) {
        return <SuggestionList {...props} label={m.editor.mention.people} empty={m.editor.mention.noResults} />;
      },
    [m],
  );
  const PageList = useMemo(
    () =>
      function PageLinkList(props: SuggestionMenuProps<MenuEntry>) {
        return <SuggestionList {...props} label={m.editor.mention.linkToPage} empty={m.editor.mention.noResults} />;
      },
    [m],
  );
  const at = useMemo(() => (query: string) => atEntries(editor, m, query, !comment), [editor, m, comment]);
  const links = useMemo(() => async (query: string) => pageLinkEntries(editor, m, query), [editor, m]);
  return (
    <>
      <SuggestionMenuController triggerCharacter="@" getItems={at} suggestionMenuComponent={List} onItemClick={(item: MenuEntry) => item.run()} floatingUIOptions={SUGGESTION_LAYER} />
      {!comment && (
        <SuggestionMenuController triggerCharacter="[[" getItems={links} suggestionMenuComponent={PageList} onItemClick={(item: MenuEntry) => item.run()} floatingUIOptions={SUGGESTION_LAYER} />
      )}
    </>
  );
}
