import { normalizeForSearch } from '@ernation/shared';
import { insertOrUpdateBlockForSlashMenu } from '@blocknote/core';
import { SuggestionMenu } from '@blocknote/core/extensions';
import { insertColumnList } from '@blocknote/xl-multi-column';
import {
  AtSign,
  AudioLines,
  Baseline,
  Bookmark,
  Calendar,
  ChevronRight,
  Code,
  Columns2,
  Columns3,
  Columns4,
  Copy,
  CornerUpRight,
  File,
  FileSymlink,
  FileText,
  FileType,
  Film,
  Heading1,
  Heading2,
  Heading3,
  Image,
  Lightbulb,
  MousePointerClick,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  ListTree,
  Minus,
  Radical,
  Route,
  Sigma,
  Smile,
  SquareCheck,
  Table,
  Table2,
  TextQuote,
  Trash2,
  Type,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { messages } from '../i18n';
import { en } from '../i18n/en';
import { tr, type Messages } from '../i18n/tr';
import { COLORS, currentBlockId, deleteBlock, duplicateBlock, editorHost, insertChildPage, insertInlineDatabase, openSourceOf, setBlockColor, type AnyEditor, type Color } from './actions';
import { focusBookmarkInput } from './blocks/bookmark';
import { openButtonSettings } from './blocks/button';
import { openFilePanel } from './blocks/media';

// The slash menu's items (parity 2.8 "Slash menüsü"): Notion's groups in its order, the title
// and one gray line in the interface language, aliases in both languages, and the five most
// used items on top for an empty query ("Önerilenler", counted in localStorage `ern.slashUse`).
// The filter folds case and Turkish letters (normalizeForSearch) and ranks a match at the start
// of the title first. An item's `run` acts on the block the "/" was typed in, read at that
// moment (actions.ts).

export type SlashGroupKey = 'suggested' | 'basic' | 'media' | 'advanced' | 'inline' | 'actions' | 'colors';
export type SlashItem = {
  key: string;
  group: SlashGroupKey;
  title: string;
  subtitle: string;
  aliases: string[];
  icon: LucideIcon;
  /** Colour items: the swatch drawn in the icon box. */
  swatch?: { text?: Color; background?: Color };
  run(editor: AnyEditor): void;
};
export type SlashGroup = { key: SlashGroupKey; title: string; items: SlashItem[] };

type ItemKey = keyof Messages['editor']['slash']['items'];

/** Media items whose blocks are drawn (Task 9: uploads, bookmark, PDF); a media item not listed here stays hidden. */
export const READY_MEDIA = new Set<string>(['image', 'video', 'audio', 'file', 'pdf', 'bookmark']);

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const insert = (editor: AnyEditor, block: Record<string, unknown>) => insertOrUpdateBlockForSlashMenu(editor, block as never) as { id: string };
const openMenu = (editor: AnyEditor, trigger: string) =>
  editor.getExtension(SuggestionMenu)?.openSuggestionMenu(trigger, { deleteTriggerCharacter: true, ignoreQueryLength: true });

type Def = { key: ItemKey; group: Exclude<SlashGroupKey, 'suggested' | 'colors'>; icon: LucideIcon; run: (editor: AnyEditor) => void };

const block = (type: string, props: Record<string, unknown> = {}) => (editor: AnyEditor) => void insert(editor, { type, props });
/** A media block, its file panel open (Yükle / Bağlantı), as BlockNote's own items do. */
const media = (type: string) => (editor: AnyEditor) => openFilePanel(editor, insert(editor, { type }).id);

const DEFS: Def[] = [
  { key: 'paragraph', group: 'basic', icon: Type, run: block('paragraph') },
  { key: 'heading1', group: 'basic', icon: Heading1, run: block('heading', { level: 1, isToggleable: false }) },
  { key: 'heading2', group: 'basic', icon: Heading2, run: block('heading', { level: 2, isToggleable: false }) },
  { key: 'heading3', group: 'basic', icon: Heading3, run: block('heading', { level: 3, isToggleable: false }) },
  { key: 'toggleHeading1', group: 'basic', icon: Heading1, run: block('heading', { level: 1, isToggleable: true }) },
  { key: 'toggleHeading2', group: 'basic', icon: Heading2, run: block('heading', { level: 2, isToggleable: true }) },
  { key: 'toggleHeading3', group: 'basic', icon: Heading3, run: block('heading', { level: 3, isToggleable: true }) },
  { key: 'todo', group: 'basic', icon: ListTodo, run: block('checkListItem') },
  { key: 'bullet', group: 'basic', icon: List, run: block('bulletListItem') },
  { key: 'numbered', group: 'basic', icon: ListOrdered, run: block('numberedListItem') },
  { key: 'toggle', group: 'basic', icon: ChevronRight, run: block('toggleListItem') },
  { key: 'quote', group: 'basic', icon: TextQuote, run: block('quote') },
  { key: 'divider', group: 'basic', icon: Minus, run: block('divider') },
  { key: 'callout', group: 'basic', icon: Lightbulb, run: block('callout') },
  {
    key: 'page',
    group: 'basic',
    icon: FileText,
    run: (editor) => {
      const id = currentBlockId(editor);
      void insertChildPage(editor, id, { title: '', at: 'line' });
    },
  },
  {
    key: 'database',
    group: 'basic',
    icon: Table2,
    run: (editor) => {
      const id = currentBlockId(editor);
      void insertChildPage(editor, id, { title: '', at: 'line', database: true });
    },
  },
  {
    key: 'databaseInline',
    group: 'basic',
    icon: Table2,
    run: (editor) => void insertInlineDatabase(editor, currentBlockId(editor)),
  },
  {
    key: 'linkedView',
    group: 'basic',
    icon: Link2,
    run: (editor) => editorHost(editor)?.openLinkedView(currentBlockId(editor), null),
  },
  {
    key: 'pageLink',
    group: 'basic',
    icon: FileSymlink,
    run: (editor) => {
      const id = currentBlockId(editor);
      editorHost(editor)?.openPageLink(id, null);
    },
  },
  {
    key: 'table',
    group: 'basic',
    icon: Table,
    run: block('table', undefined),
  },
  { key: 'columns2', group: 'basic', icon: Columns2, run: (editor) => insertColumnList(editor as never, 2) },
  { key: 'columns3', group: 'basic', icon: Columns3, run: (editor) => insertColumnList(editor as never, 3) },
  { key: 'columns4', group: 'basic', icon: Columns4, run: (editor) => insertColumnList(editor as never, 4) },
  { key: 'columns5', group: 'basic', icon: Columns4, run: (editor) => insertColumnList(editor as never, 5) },
  { key: 'image', group: 'media', icon: Image, run: media('image') },
  { key: 'video', group: 'media', icon: Film, run: media('video') },
  { key: 'audio', group: 'media', icon: AudioLines, run: media('audio') },
  { key: 'file', group: 'media', icon: File, run: media('file') },
  { key: 'pdf', group: 'media', icon: FileType, run: media('pdf') },
  { key: 'bookmark', group: 'media', icon: Bookmark, run: (editor) => focusBookmarkInput(insert(editor, { type: 'bookmark' }).id) },
  { key: 'code', group: 'media', icon: Code, run: block('codeBlock') },
  { key: 'toc', group: 'advanced', icon: ListTree, run: block('toc') },
  {
    key: 'equation',
    group: 'advanced',
    icon: Sigma,
    run: (editor) => openSourceOf(editor, insert(editor, { type: 'equation' }).id),
  },
  {
    key: 'mermaid',
    group: 'advanced',
    icon: Workflow,
    run: (editor) => openSourceOf(editor, insert(editor, { type: 'mermaid' }).id),
  },
  { key: 'breadcrumb', group: 'advanced', icon: Route, run: block('breadcrumb') },
  { key: 'button', group: 'advanced', icon: MousePointerClick, run: (editor) => openButtonSettings(editor, insert(editor, { type: 'button', props: { name: messages().editor.button.newName } }).id) },
  { key: 'mentionPerson', group: 'inline', icon: AtSign, run: (editor) => openMenu(editor, '@') },
  { key: 'mentionPage', group: 'inline', icon: FileSymlink, run: (editor) => openMenu(editor, '[[') },
  {
    key: 'date',
    group: 'inline',
    icon: Calendar,
    run: (editor) => editor.insertInlineContent([{ type: 'mention', props: { kind: 'date', date: today() } }, ' '] as never),
  },
  { key: 'emoji', group: 'inline', icon: Smile, run: (editor) => openMenu(editor, ':') },
  {
    key: 'inlineEquation',
    group: 'inline',
    icon: Radical,
    run: (editor) => {
      editor.insertInlineContent([{ type: 'inlineEquation', props: { latex: '' } }] as never);
      openSourceOf(editor, null);
    },
  },
  { key: 'delete', group: 'actions', icon: Trash2, run: (editor) => deleteBlock(editor, currentBlockId(editor)) },
  { key: 'duplicate', group: 'actions', icon: Copy, run: (editor) => void duplicateBlock(editor, currentBlockId(editor)) },
  { key: 'moveTo', group: 'actions', icon: CornerUpRight, run: (editor) => editorHost(editor)?.openMove(currentBlockId(editor), null) },
];

/** The table BlockNote's own slash item inserts: two rows of three empty cells. */
const EMPTY_TABLE = { type: 'tableContent', rows: [{ cells: ['', '', ''] }, { cells: ['', '', ''] }] };

const aliasesOf = (key: ItemKey) =>
  [tr, en].flatMap((m) => [m.editor.slash.items[key].title, ...m.editor.slash.items[key].aliases.split(',')]).map((a) => a.trim()).filter(Boolean);

/** The item list of a group; colour items: Default, then each colour and its background. */
function colorItems(m: Messages): SlashItem[] {
  const item = m.editor.slash.items.colorDefault;
  const items: SlashItem[] = [
    {
      key: 'colorDefault',
      group: 'colors',
      title: item.title,
      subtitle: item.subtitle,
      aliases: aliasesOf('colorDefault'),
      icon: Baseline,
      swatch: {},
      run: (editor) => setBlockColor(editor, currentBlockId(editor), { text: 'default', background: 'default' }),
    },
  ];
  for (const color of COLORS) {
    const names = [tr, en].map((c) => c.colors[color]);
    items.push({
      key: `color-${color}`,
      group: 'colors',
      title: m.colors[color],
      subtitle: m.editor.slash.textColor,
      aliases: [...names, color],
      icon: Baseline,
      swatch: { text: color },
      run: (editor) => setBlockColor(editor, currentBlockId(editor), { text: color }),
    });
    items.push({
      key: `color-${color}-background`,
      group: 'colors',
      title: m.editor.slash.background(m.colors[color]),
      subtitle: m.editor.slash.backgroundColor,
      aliases: [tr, en].map((c) => c.editor.slash.background(c.colors[color])),
      icon: Baseline,
      swatch: { background: color },
      run: (editor) => setBlockColor(editor, currentBlockId(editor), { background: color }),
    });
  }
  return items;
}

const GROUP_ORDER: SlashGroupKey[] = ['basic', 'media', 'advanced', 'inline', 'actions', 'colors'];

/**
 * The items a button's nested editor leaves out (F13): a sub-page, a database (full page, inline or
 * linked view), columns and another button cannot be in a template; the page picker, "Taşı" and the
 * mention menus need the page's own editor (its host), which the nested one has not.
 */
export const NESTED_EXCLUDED: ReadonlySet<string> = new Set([
  'page', 'database', 'databaseInline', 'linkedView', 'pageLink', 'columns2', 'columns3', 'columns4', 'columns5', 'button', 'moveTo', 'mentionPerson', 'mentionPage',
]);

/** The menu's groups in order; "Önerilenler" (the five most used in `recent`) first when anything was used. `nested`: the items of a button's template editor. */
export function slashItems(m: Messages, recent: Record<string, number>, nested = false): SlashGroup[] {
  const base: SlashItem[] = DEFS.filter((d) => (d.group !== 'media' || d.key === 'code' || READY_MEDIA.has(d.key)) && !(nested && NESTED_EXCLUDED.has(d.key))).map((d) => ({
    key: d.key,
    group: d.group,
    title: m.editor.slash.items[d.key].title,
    subtitle: m.editor.slash.items[d.key].subtitle,
    aliases: aliasesOf(d.key),
    icon: d.key === 'todo' ? SquareCheck : d.icon,
    run: d.key === 'table' ? (editor) => void insert(editor, { type: 'table', content: EMPTY_TABLE }) : d.run,
  }));
  const all = [...base, ...colorItems(m)];
  const groups: SlashGroup[] = GROUP_ORDER.map((key) => ({ key, title: m.editor.slash.groups[key], items: all.filter((i) => i.group === key) }));
  const byKey = new Map(all.map((i) => [i.key, i]));
  const top = Object.entries(recent)
    .filter(([k, n]) => n > 0 && byKey.has(k))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([k]) => ({ ...byKey.get(k)!, group: 'suggested' as const }));
  if (top.length) groups.unshift({ key: 'suggested', title: m.editor.slash.groups.suggested, items: top });
  return groups;
}

/** How well `query` (folded) matches an item: 0 title start … 4 anywhere; null for no match. */
function rank(item: SlashItem, q: string): number | null {
  const title = normalizeForSearch(item.title);
  if (title.startsWith(q)) return 0;
  if (title.split(/\s+/).some((w) => w.startsWith(q))) return 1;
  const aliases = item.aliases.map(normalizeForSearch);
  if (aliases.some((a) => a.startsWith(q))) return 2;
  if (title.includes(q)) return 3;
  if (aliases.some((a) => a.includes(q))) return 4;
  return null;
}

/** The items for a query: every group in order for an empty one, else the matches best first (no suggestions). */
export function filterSlash(groups: SlashGroup[], query: string): SlashItem[] {
  const q = normalizeForSearch(query.trim());
  if (!q) return groups.flatMap((g) => g.items);
  const found: { item: SlashItem; score: number; index: number }[] = [];
  let index = 0;
  for (const g of groups) {
    if (g.key === 'suggested') continue;
    for (const item of g.items) {
      const score = rank(item, q);
      if (score !== null) found.push({ item, score, index });
      index++;
    }
  }
  return found.sort((a, b) => a.score - b.score || a.index - b.index).map((f) => f.item);
}

const USE_KEY = 'ern.slashUse';

/** How often each item was picked (localStorage `ern.slashUse`; empty when storage is blocked). */
export function readSlashUse(): Record<string, number> {
  try {
    const v = JSON.parse(localStorage.getItem(USE_KEY) ?? '{}') as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === 'number' && Number.isFinite(n)));
  } catch {
    return {};
  }
}

/** Counts one pick of an item. */
export function recordSlashUse(key: string) {
  const uses = readSlashUse();
  uses[key] = (uses[key] ?? 0) + 1;
  try {
    localStorage.setItem(USE_KEY, JSON.stringify(uses));
  } catch {
    // Storage blocked: the menu just has no suggestions.
  }
}
