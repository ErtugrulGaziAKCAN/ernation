// An invented Notion workspace for the extract tests (Plan 8 Task 7). Nothing here comes from a real
// workspace: ids are made up, emails use the *.test domain, file hosts are fake.
import type { Inventory } from '../../src/inventory';
import type {
  NotionBlock,
  NotionComment,
  NotionDatabase,
  NotionDataSource,
  NotionPage,
  NotionPropertyItem,
  NotionRichText,
  NotionUser,
} from '../../src/notion/types';

/** A made-up UUID v4 ending in `n`. */
export const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

export const IDS = {
  ayse: id(0x1),
  bora: id(0x2),
  teamspace: id(0x900),
  root: id(0x100),
  child: id(0x101),
  private: id(0x102),
  nested: id(0x110),
  toggle: id(0x201),
  toggleText: id(0x202),
  nestedToggle: id(0x203),
  nestedToggleText: id(0x204),
  columns: id(0x210),
  column1: id(0x211),
  innerColumns: id(0x212),
  innerColumn1: id(0x213),
  innerText1: id(0x214),
  innerColumn2: id(0x215),
  innerText2: id(0x216),
  column2: id(0x217),
  column2Text: id(0x218),
  synced: id(0x220),
  syncedText: id(0x221),
  syncedRef: id(0x222),
  table: id(0x230),
  tableRow1: id(0x231),
  tableRow2: id(0x232),
  linkedView: id(0x240),
  childText: id(0x250),
  orphanRef: id(0x251),
  orphanOriginal: id(0x2a0),
  orphanText: id(0x2a1),
  nestedText: id(0x260),
  image: id(0x270),
  privateText: id(0x271),
  comment: id(0x280),
  discussion: id(0x281),
  database: id(0x300),
  dataSource: id(0x310),
  otherDataSource: id(0x320),
  row1: id(0x401),
  row2: id(0x402),
  row3: id(0x403),
  trashedRow: id(0x404),
  row1Text: id(0x411),
  row2Text: id(0x412),
  row2Item: id(0x413),
  row3Text: id(0x414),
} as const;

/** Relation targets of row 1: 30 pages (outside the extract; the transform reports them). */
export const RELATED = Array.from({ length: 30 }, (_, i) => id(0x500 + i));

export const IMAGE_URL = `https://files.notion.test/space/${IDS.image}/foto.png`;
export const IMAGE_BYTES = new TextEncoder().encode('invented image bytes');

/** Property ids as Notion sends them: percent-encoded. */
export const PROP = { title: 'title', related: '%3ARel', count: 'f%3D1', points: 'Pn', double: 'Ik' } as const;

const T0 = '2026-11-20T10:00:00.000Z';

export function text(content: string): NotionRichText[] {
  return [
    {
      type: 'text',
      plain_text: content,
      href: null,
      annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' },
      text: { content, link: null },
    },
  ];
}

const who = (u: string) => ({ object: 'user' as const, id: u });

function block(blockId: string, type: string, payload: Record<string, unknown>, hasChildren = false): NotionBlock {
  return { object: 'block', id: blockId, type, has_children: hasChildren, created_time: T0, last_edited_time: T0, in_trash: false, [type]: payload };
}
const paragraph = (blockId: string, content: string) => block(blockId, 'paragraph', { rich_text: text(content), color: 'default' });

function page(pageId: string, parent: NotionPage['parent'], properties: NotionPage['properties'], edited = T0): NotionPage {
  return {
    object: 'page',
    id: pageId,
    parent,
    icon: { type: 'emoji', emoji: '📄' },
    cover: null,
    created_time: T0,
    created_by: who(IDS.ayse),
    last_edited_time: edited,
    last_edited_by: who(IDS.ayse),
    in_trash: false,
    // Notion's lock flag, as the API gives it (P8-R103: no lock:unknown item names every page).
    is_locked: false,
    properties,
  };
}
const titled = (pageId: string, title: string, parent: NotionPage['parent']) =>
  page(pageId, parent, { title: { id: 'title', type: 'title', title: text(title) } });

function row(rowId: string, title: string, related: string[], edited = T0, inTrash = false): NotionPage {
  const p = page(
    rowId,
    { type: 'data_source_id', data_source_id: IDS.dataSource, database_id: IDS.database },
    {
      Ad: { id: PROP.title, type: 'title', title: text(title) },
      İlgili: { id: PROP.related, type: 'relation', relation: related.slice(0, 25).map((r) => ({ id: r })), has_more: related.length > 25 },
      Sayı: { id: PROP.count, type: 'formula', formula: { type: 'number', number: Math.min(related.length, 25) } },
      Puan: { id: PROP.points, type: 'number', number: 2 },
      'İki kat': { id: PROP.double, type: 'formula', formula: { type: 'number', number: 4 } },
      Ekler: { id: 'Ek', type: 'files', files: [{ name: 'bağlantı', type: 'external', external: { url: 'https://example.test/ek.pdf' } }] },
    },
    edited,
  );
  p.in_trash = inTrash;
  return p;
}

export type FakeWorkspace = {
  users: NotionUser[];
  pages: Map<string, NotionPage>;
  databases: Map<string, NotionDatabase>;
  dataSources: Map<string, NotionDataSource>;
  blocks: Map<string, NotionBlock>;
  /** Children of a page or block, in order. */
  children: Map<string, string[]>;
  comments: NotionComment[];
  /** `<page id>/<decoded property id>` → the property item(s) Notion would give. */
  propertyItems: Map<string, NotionPropertyItem | NotionPropertyItem[]>;
  /** File URL without its query → bytes. */
  files: Map<string, { bytes: Uint8Array; mime: string }>;
  /** Views through the REST endpoint, when the fake serves one. */
  views: Map<string, object[]>;
  /** Ids outside the extract that Notion answers as objects in its trash (verify's probe). */
  outsideTrashed?: Set<string>;
};

/** A fresh copy of the invented workspace (tests may change it). */
export function workspace(): FakeWorkspace {
  const users: NotionUser[] = [
    { object: 'user', id: IDS.ayse, type: 'person', name: 'Ayşe Test', avatar_url: null, person: { email: 'ayse@ernation.test' } },
    { object: 'user', id: IDS.bora, type: 'person', name: 'Bora Test', avatar_url: null, person: { email: 'bora@ernation.test' } },
  ];
  const pages = new Map<string, NotionPage>();
  const add = (p: NotionPage) => pages.set(p.id, p);
  add(titled(IDS.root, 'Ana Sayfa', { type: 'workspace', workspace: true }));
  add(titled(IDS.child, 'Alt Sayfa', { type: 'page_id', page_id: IDS.root }));
  add(titled(IDS.nested, 'İç Sayfa', { type: 'block_id', block_id: IDS.toggle }));
  add(titled(IDS.private, 'Özel Notlar', { type: 'workspace', workspace: true }));
  add(row(IDS.row1, 'Birinci görev', RELATED));
  add(row(IDS.row2, 'İkinci görev', RELATED.slice(0, 2), '2026-11-25T08:00:00.000Z'));
  add(row(IDS.row3, 'Üçüncü görev', []));
  add(row(IDS.trashedRow, 'Silinen görev', [], T0, true));

  const blocks = new Map<string, NotionBlock>();
  const children = new Map<string, string[]>();
  const put = (parent: string, ...list: NotionBlock[]) => {
    for (const b of list) blocks.set(b.id, { ...b, parent: { type: 'block_id', block_id: parent } });
    children.set(parent, [...(children.get(parent) ?? []), ...list.map((b) => b.id)]);
  };
  put(
    IDS.root,
    block(IDS.toggle, 'toggle', { rich_text: text('Ayrıntılar'), color: 'default' }, true),
    block(IDS.columns, 'column_list', {}, true),
    block(IDS.synced, 'synced_block', { synced_from: null }, true),
    block(IDS.syncedRef, 'synced_block', { synced_from: { type: 'block_id', block_id: IDS.synced } }, true),
    block(IDS.table, 'table', { table_width: 2, has_column_header: true, has_row_header: false }, true),
    block(IDS.child, 'child_page', { title: 'Alt Sayfa' }, true),
    block(IDS.database, 'child_database', { title: 'Görevler' }),
    block(IDS.linkedView, 'child_database', { title: 'Görevler görünümü' }),
  );
  put(IDS.toggle, paragraph(IDS.toggleText, 'İç metin'), block(IDS.nestedToggle, 'toggle', { rich_text: text('Daha fazla'), color: 'default' }, true), block(IDS.nested, 'child_page', { title: 'İç Sayfa' }, true));
  put(IDS.nestedToggle, paragraph(IDS.nestedToggleText, 'En içteki metin'));
  put(IDS.columns, block(IDS.column1, 'column', {}, true), block(IDS.column2, 'column', {}, true));
  put(IDS.column1, block(IDS.innerColumns, 'column_list', {}, true));
  put(IDS.innerColumns, block(IDS.innerColumn1, 'column', {}, true), block(IDS.innerColumn2, 'column', {}, true));
  put(IDS.innerColumn1, paragraph(IDS.innerText1, 'Sol iç sütun'));
  put(IDS.innerColumn2, paragraph(IDS.innerText2, 'Sağ iç sütun'));
  put(IDS.column2, paragraph(IDS.column2Text, 'Sağ sütun'));
  put(IDS.synced, paragraph(IDS.syncedText, 'Eşitlenen metin'));
  // Notion serves a reference's children as the original's; the walk must not ask.
  children.set(IDS.syncedRef, [IDS.syncedText]);
  put(
    IDS.table,
    block(IDS.tableRow1, 'table_row', { cells: [text('Ad'), text('Durum')] }),
    block(IDS.tableRow2, 'table_row', { cells: [text('Bir'), []] }),
  );
  put(
    IDS.child,
    paragraph(IDS.childText, 'Alt sayfa metni'),
    // A reference whose original lives on a page the extract never reaches: Notion serves the
    // original's content as the reference's children.
    block(IDS.orphanRef, 'synced_block', { synced_from: { type: 'block_id', block_id: IDS.orphanOriginal } }, true),
  );
  put(IDS.orphanRef, paragraph(IDS.orphanText, 'Başka sayfadan eşitlenen metin'));
  put(IDS.nested, paragraph(IDS.nestedText, 'İç sayfa metni'));
  put(
    IDS.private,
    block(IDS.image, 'image', { type: 'file', file: { url: `${IMAGE_URL}?sig=1`, expiry_time: '2026-11-20T11:00:00.000Z' }, caption: [] }),
    paragraph(IDS.privateText, 'Özel metin'),
  );
  put(IDS.row1, paragraph(IDS.row1Text, 'Görev ayrıntısı'));
  put(IDS.row2, paragraph(IDS.row2Text, 'Not'), block(IDS.row2Item, 'bulleted_list_item', { rich_text: text('Madde'), color: 'default' }));
  put(IDS.row3, paragraph(IDS.row3Text, 'Boş değil'));

  const database: NotionDatabase = {
    object: 'database',
    id: IDS.database,
    parent: { type: 'page_id', page_id: IDS.root },
    title: text('Görevler'),
    icon: null,
    cover: null,
    created_time: T0,
    last_edited_time: T0,
    in_trash: false,
    is_locked: false,
    is_inline: true,
    data_sources: [{ id: IDS.dataSource, name: 'Görevler' }],
  };
  const dataSource: NotionDataSource = {
    object: 'data_source',
    id: IDS.dataSource,
    title: text('Görevler'),
    last_edited_time: T0,
    properties: {
      Ad: { id: PROP.title, name: 'Ad', type: 'title', title: {} },
      İlgili: { id: PROP.related, name: 'İlgili', type: 'relation', relation: { data_source_id: IDS.otherDataSource, single_property: {} } },
      Sayı: { id: PROP.count, name: 'Sayı', type: 'formula', formula: { expression: `{{notion:block_property:${PROP.related}:${IDS.dataSource}:x}}.length()` } },
      Puan: { id: PROP.points, name: 'Puan', type: 'number', number: { format: 'number' } },
      'İki kat': { id: PROP.double, name: 'İki kat', type: 'formula', formula: { expression: `{{notion:block_property:${PROP.points}:${IDS.dataSource}:x}} * 2` } },
      Ekler: { id: 'Ek', name: 'Ekler', type: 'files', files: {} },
    },
  };

  const comments: NotionComment[] = [
    {
      object: 'comment',
      id: IDS.comment,
      discussion_id: IDS.discussion,
      parent: { type: 'page_id', page_id: IDS.private },
      created_by: who(IDS.bora),
      created_time: T0,
      rich_text: text('Buna bakalım'),
    },
  ];

  const propertyItems = new Map<string, NotionPropertyItem | NotionPropertyItem[]>();
  const relationItems = (targets: string[]) => targets.map((t) => ({ object: 'property_item' as const, id: ':Rel', type: 'relation', relation: { id: t } }));
  propertyItems.set(`${IDS.row1}/:Rel`, relationItems(RELATED));
  propertyItems.set(`${IDS.row1}/f=1`, { object: 'property_item', id: 'f=1', type: 'formula', formula: { type: 'number', number: 30 } });

  return {
    users,
    pages,
    databases: new Map([[database.id, database]]),
    dataSources: new Map([[dataSource.id, dataSource]]),
    blocks,
    children,
    comments,
    propertyItems,
    files: new Map([[IMAGE_URL, { bytes: IMAGE_BYTES, mime: 'image/png' }]]),
    views: new Map([[IDS.database, [{ object: 'view', id: id(0x330), name: 'Tablo', type: 'table' }]]]),
  };
}

/** The inventory the controller would write for the fixture. */
export function inventory(): Inventory {
  return {
    teamspaces: [
      {
        notion_id: IDS.teamspace,
        name: 'Merkez',
        access: 'open',
        is_default: true,
        members: [
          { notion_user: IDS.ayse, role: 'owner' },
          { notion_user: IDS.bora, role: 'member' },
        ],
        target: { mode: 'new', is_default: false },
      },
    ],
    roots: [
      { id: IDS.root, kind: 'page', owner: IDS.ayse, space: { kind: 'teamspace', teamspace: IDS.teamspace } },
      { id: IDS.private, kind: 'page', owner: IDS.ayse, space: { kind: 'private', owner: IDS.ayse } },
    ],
    favorites: [],
    templates: [],
    overrides: { [IDS.linkedView]: { type: 'linked_view', data_source_id: IDS.dataSource } },
    full_width: [],
  };
}
