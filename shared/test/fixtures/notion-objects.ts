// Invented data only. A schema with one property of every type, a row of it as the Workspace DO
// hands it to the Notion object model (NotionRowInput, P7-R15/F8: no worker type), and the Notion
// JSON each property value reads as. The relation points at the database itself; a second
// database (HIDDEN_DB) is one the reader cannot see.
import type { PropertyDef, Schema } from '../../src/database';
import type { NotionCtx, NotionRowInput, PageMeta } from '../../src/notion';

export const DB = '5a7d0c1e-2b3f-4a5c-8d9e-0f1a2b3c4d5e';
/** The data source id of DB (differs from it, as after a Notion import). */
export const DS = '6b8e1d2f-3c40-4b6d-9e0f-1a2b3c4d5e6f';
export const HIDDEN_DB = '9f000000-0000-4000-8000-0000000000aa';
export const HIDDEN_PAGE = '9f000000-0000-4000-8000-0000000000bb';
export const PARENT_PAGE = '3c000000-0000-4000-8000-000000000001';
export const ORIGIN = 'https://ernation.example';
export const NOW = Date.parse('2026-12-02T08:00:00.000Z');

export const PEOPLE = {
  ada: 'a0000000-0000-4000-8000-00000000000a',
  can: 'a0000000-0000-4000-8000-00000000000c',
  /** Someone the reader may not list (P4-R65): no name. */
  gizli: 'a0000000-0000-4000-8000-00000000000f',
} as const;
const NAMES: Record<string, string> = { [PEOPLE.ada]: 'Ada', [PEOPLE.can]: 'Can' };

export const ROWS = {
  self: 'c0000000-0000-4000-8000-000000000001',
  other: 'c0000000-0000-4000-8000-000000000002',
  third: 'c0000000-0000-4000-8000-000000000003',
} as const;
const FILE_URL = `/api/files/${ROWS.self}/f0000000-0000-4000-8000-000000000001`;

const DATE_CFG = { date_format: 'full', time_format: '24' } as const;

export const P = {
  title: { id: 'title', name: 'Görev', type: 'title', config: {} },
  rich_text: { id: 'notlar01', name: 'Notlar', type: 'rich_text', description: 'Serbest not', config: {} },
  number: { id: 'puan0001', name: 'Puan', type: 'number', config: { format: 'lira', decimals: null, show_as: 'number', color: 'green', divide_by: 100 } },
  select: {
    id: 'oncelik1',
    name: 'Öncelik',
    type: 'select',
    config: { options: [{ id: 'op-yuks', name: 'Yüksek', color: 'red' }, { id: 'op-dusk', name: 'Düşük', color: 'default' }] },
  },
  multi_select: {
    id: 'etiket01',
    name: 'Etiketler',
    type: 'multi_select',
    config: { options: [{ id: 'tg-a', name: 'arayüz', color: 'purple' }, { id: 'tg-b', name: 'veri', color: 'blue' }] },
  },
  status: {
    id: 'durum001',
    name: 'Durum',
    type: 'status',
    config: {
      options: [
        { id: 'st-yeni', name: 'Yeni', color: 'default' },
        { id: 'st-isle', name: 'İşlemde', color: 'blue' },
        { id: 'st-tamm', name: 'Tamamlandı', color: 'green' },
      ],
      groups: [
        { id: 'to_do', option_ids: ['st-yeni'] },
        { id: 'in_progress', option_ids: ['st-isle'] },
        { id: 'complete', option_ids: ['st-tamm'] },
      ],
      default: 'st-yeni',
    },
  },
  date: { id: 'tarih001', name: 'Tarih', type: 'date', config: DATE_CFG },
  people: { id: 'kisi0001', name: 'Kişiler', type: 'people', config: { limit: null, row_access: null } },
  files: { id: 'dosya001', name: 'Dosyalar', type: 'files', config: {} },
  checkbox: { id: 'bitti001', name: 'Bitti', type: 'checkbox', config: {} },
  url: { id: 'adres001', name: 'Adres', type: 'url', config: {} },
  email: { id: 'posta001', name: 'Posta', type: 'email', config: {} },
  phone: { id: 'tel00001', name: 'Telefon', type: 'phone', config: {} },
  relation: { id: 'bagli001', name: 'Bağlı', type: 'relation', config: { target: DB, partner: 'geri0001', limit: null } },
  back: { id: 'geri0001', name: 'Geri', type: 'relation', config: { target: DB, partner: 'bagli001', limit: null } },
  rollup: { id: 'toplam01', name: 'Toplam', type: 'rollup', config: { relation: 'bagli001', target: 'puan0001', function: 'sum' } },
  list_rollup: { id: 'puanlar1', name: 'Puanlar', type: 'rollup', config: { relation: 'bagli001', target: 'puan0001', function: 'show_original' } },
  formula: { id: 'iki00001', name: 'İki kat', type: 'formula', config: { expression: 'prop("Puan") * 2' } },
  unique_id: { id: 'kimlik01', name: 'Kimlik', type: 'unique_id', config: { prefix: 'GRV' } },
  created_time: { id: 'olusma01', name: 'Oluşma', type: 'created_time', config: DATE_CFG },
  created_by: { id: 'olusan01', name: 'Oluşturan', type: 'created_by', config: {} },
  last_edited_time: { id: 'duzenl01', name: 'Düzenlenme', type: 'last_edited_time', config: DATE_CFG },
  last_edited_by: { id: 'duzenl02', name: 'Düzenleyen', type: 'last_edited_by', config: {} },
  place: { id: 'yer00001', name: 'Yer', type: 'place', config: {} },
  hidden_relation: { id: 'gizli001', name: 'Gizli bağ', type: 'relation', config: { target: null, partner: null, limit: null } },
  hidden_rollup: { id: 'gizli002', name: 'Gizli toplam', type: 'rollup', config: { relation: 'gizli001', target: null, function: 'count' } },
} as unknown as Record<string, PropertyDef>;

export const SCHEMA: Schema = { properties: Object.values(P), sub_items: null };

export const CTX: NotionCtx = {
  origin: ORIGIN,
  now: NOW,
  tz: 'Europe/Istanbul',
  lang: 'tr',
  dataSourceOf: (db) => (db === DB ? DS : db),
  visible: (id) => id !== HIDDEN_DB && id !== HIDDEN_PAGE,
  userName: (id) => NAMES[id] ?? null,
  formulaTypes: new Map([['iki00001', 'number']]),
  schemaOf: (db) => (db === DB ? SCHEMA : null),
};

export const ROW: NotionRowInput = {
  id: ROWS.self,
  title: [{ type: 'text', text: 'Giriş ekranı', styles: { bold: true } }],
  icon: '🧭',
  cover: null,
  created_at: Date.parse('2026-11-20T09:00:00.000Z'),
  created_by: PEOPLE.ada,
  edited_at: Date.parse('2026-12-01T10:05:00.000Z'),
  edited_by: PEOPLE.can,
  trashed_at: null,
  locked: false,
  unique_num: 7,
  values: {
    notlar01: [{ type: 'text', text: 'Bkz. ', styles: {} }, { type: 'link', href: 'https://ornek.test/a', content: [{ type: 'text', text: 'belge', styles: { italic: true } }] }],
    puan0001: 12.5,
    oncelik1: 'op-yuks',
    etiket01: ['tg-a', 'tg-b'],
    durum001: 'st-isle',
    tarih001: { start: '2026-12-01T00:30', end: null, tz: 'Europe/Istanbul' },
    kisi0001: [PEOPLE.ada, PEOPLE.gizli],
    dosya001: [
      { name: 'plan.pdf', url: FILE_URL },
      { name: 'dış.png', url: 'https://ornek.test/d.png' },
    ],
    bitti001: true,
    adres001: 'https://ornek.test',
    posta001: 'ada@ornek.test',
    tel00001: '+90 555 000 00 00',
    bagli001: [ROWS.other, HIDDEN_PAGE, ROWS.third],
    yer00001: { name: 'Ofis', address: 'Moda Cad. 1', lat: 40.98, lng: 29.02 },
  },
  computed: {
    toplam01: { t: 'number', v: 20 },
    puanlar1: { t: 'list', v: [{ t: 'number', v: 8 }, { t: 'number', v: 12 }] },
    iki00001: { t: 'number', v: 25 },
  },
  hidden: { bagli001: 1 },
};

export const META: PageMeta = {
  id: ROWS.self,
  parent_kind: 'database',
  parent_id: DB,
  space_kind: 'teamspace',
  db_id: DB,
  icon: '🧭',
  cover: null,
  locked: false,
  trashed_at: null,
  created_at: ROW.created_at,
  created_by: ROW.created_by,
  edited_at: ROW.edited_at,
  edited_by: ROW.edited_by,
  title: 'Giriş ekranı',
};

const plain = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' };
const text = (content: string, annotations = plain, url: string | null = null) => ({
  type: 'text',
  text: { content, link: url === null ? null : { url } },
  annotations,
  plain_text: content,
  href: url,
});

/** The Notion JSON of ROW's value of each property, by property name. */
export const EXPECTED: Record<string, unknown> = {
  Görev: { id: 'title', type: 'title', title: [text('Giriş ekranı', { ...plain, bold: true })] },
  Notlar: { id: 'notlar01', type: 'rich_text', rich_text: [text('Bkz. '), text('belge', { ...plain, italic: true }, 'https://ornek.test/a')] },
  Puan: { id: 'puan0001', type: 'number', number: 12.5 },
  Öncelik: { id: 'oncelik1', type: 'select', select: { id: 'op-yuks', name: 'Yüksek', color: 'red' } },
  Etiketler: {
    id: 'etiket01',
    type: 'multi_select',
    multi_select: [{ id: 'tg-a', name: 'arayüz', color: 'purple' }, { id: 'tg-b', name: 'veri', color: 'blue' }],
  },
  Durum: { id: 'durum001', type: 'status', status: { id: 'st-isle', name: 'İşlemde', color: 'blue' } },
  Tarih: { id: 'tarih001', type: 'date', date: { start: '2026-12-01T00:30:00.000+03:00', end: null, time_zone: null } },
  Kişiler: {
    id: 'kisi0001',
    type: 'people',
    people: [{ object: 'user', id: PEOPLE.ada, name: 'Ada' }, { object: 'user', id: PEOPLE.gizli }],
    has_more: false,
  },
  Dosyalar: {
    id: 'dosya001',
    type: 'files',
    files: [
      { name: 'plan.pdf', type: 'file', file: { url: ORIGIN + FILE_URL, expiry_time: '2026-12-02T09:00:00.000Z' } },
      { name: 'dış.png', type: 'external', external: { url: 'https://ornek.test/d.png' } },
    ],
  },
  Bitti: { id: 'bitti001', type: 'checkbox', checkbox: true },
  Adres: { id: 'adres001', type: 'url', url: 'https://ornek.test' },
  Posta: { id: 'posta001', type: 'email', email: 'ada@ornek.test' },
  Telefon: { id: 'tel00001', type: 'phone_number', phone_number: '+90 555 000 00 00' },
  Bağlı: { id: 'bagli001', type: 'relation', relation: [{ id: ROWS.other }, { id: ROWS.third }], has_more: false },
  Geri: { id: 'geri0001', type: 'relation', relation: [], has_more: false },
  Toplam: { id: 'toplam01', type: 'rollup', rollup: { type: 'number', number: 20, function: 'sum' } },
  Puanlar: {
    id: 'puanlar1',
    type: 'rollup',
    rollup: { type: 'array', array: [{ type: 'number', number: 8 }, { type: 'number', number: 12 }], function: 'show_original' },
  },
  'İki kat': { id: 'iki00001', type: 'formula', formula: { type: 'number', number: 25 } },
  Kimlik: { id: 'kimlik01', type: 'unique_id', unique_id: { prefix: 'GRV', number: 7 } },
  Oluşma: { id: 'olusma01', type: 'created_time', created_time: '2026-11-20T09:00:00.000Z' },
  Oluşturan: { id: 'olusan01', type: 'created_by', created_by: { object: 'user', id: PEOPLE.ada } },
  Düzenlenme: { id: 'duzenl01', type: 'last_edited_time', last_edited_time: '2026-12-01T10:05:00.000Z' },
  Düzenleyen: { id: 'duzenl02', type: 'last_edited_by', last_edited_by: { object: 'user', id: PEOPLE.can } },
  Yer: { id: 'yer00001', type: 'place', place: { name: 'Ofis', address: 'Moda Cad. 1', lat: 40.98, lon: 29.02 } },
  'Gizli bağ': { id: 'gizli001', type: 'relation', relation: [], has_more: false },
  'Gizli toplam': { id: 'gizli002', type: 'rollup', rollup: { type: 'number', number: null, function: 'count' } },
};

/** The Notion property schema of each property (GET data source), by property name. */
export const EXPECTED_SCHEMA: Record<string, unknown> = {
  Görev: { id: 'title', name: 'Görev', type: 'title', description: '', title: {} },
  Notlar: { id: 'notlar01', name: 'Notlar', type: 'rich_text', description: 'Serbest not', rich_text: {} },
  Puan: { id: 'puan0001', name: 'Puan', type: 'number', description: '', number: { format: 'lira' } },
  Öncelik: {
    id: 'oncelik1',
    name: 'Öncelik',
    type: 'select',
    description: '',
    select: { options: [{ id: 'op-yuks', name: 'Yüksek', color: 'red', description: null }, { id: 'op-dusk', name: 'Düşük', color: 'default', description: null }] },
  },
  Etiketler: {
    id: 'etiket01',
    name: 'Etiketler',
    type: 'multi_select',
    description: '',
    multi_select: { options: [{ id: 'tg-a', name: 'arayüz', color: 'purple', description: null }, { id: 'tg-b', name: 'veri', color: 'blue', description: null }] },
  },
  Durum: {
    id: 'durum001',
    name: 'Durum',
    type: 'status',
    description: '',
    status: {
      options: [
        { id: 'st-yeni', name: 'Yeni', color: 'default', description: null },
        { id: 'st-isle', name: 'İşlemde', color: 'blue', description: null },
        { id: 'st-tamm', name: 'Tamamlandı', color: 'green', description: null },
      ],
      groups: [
        { id: 'to_do', name: 'To-do', color: 'gray', option_ids: ['st-yeni'] },
        { id: 'in_progress', name: 'In progress', color: 'blue', option_ids: ['st-isle'] },
        { id: 'complete', name: 'Complete', color: 'green', option_ids: ['st-tamm'] },
      ],
      default_option: 'Yeni',
    },
  },
  Tarih: { id: 'tarih001', name: 'Tarih', type: 'date', description: '', date: {} },
  Kişiler: { id: 'kisi0001', name: 'Kişiler', type: 'people', description: '', people: {} },
  Dosyalar: { id: 'dosya001', name: 'Dosyalar', type: 'files', description: '', files: {} },
  Bitti: { id: 'bitti001', name: 'Bitti', type: 'checkbox', description: '', checkbox: {} },
  Adres: { id: 'adres001', name: 'Adres', type: 'url', description: '', url: {} },
  Posta: { id: 'posta001', name: 'Posta', type: 'email', description: '', email: {} },
  Telefon: { id: 'tel00001', name: 'Telefon', type: 'phone_number', description: '', phone_number: {} },
  Bağlı: {
    id: 'bagli001',
    name: 'Bağlı',
    type: 'relation',
    description: '',
    relation: { data_source_id: DS, database_id: DB, type: 'dual_property', dual_property: { synced_property_id: 'geri0001', synced_property_name: 'Geri' } },
  },
  Geri: {
    id: 'geri0001',
    name: 'Geri',
    type: 'relation',
    description: '',
    relation: { data_source_id: DS, database_id: DB, type: 'dual_property', dual_property: { synced_property_id: 'bagli001', synced_property_name: 'Bağlı' } },
  },
  Toplam: {
    id: 'toplam01',
    name: 'Toplam',
    type: 'rollup',
    description: '',
    rollup: { relation_property_id: 'bagli001', relation_property_name: 'Bağlı', rollup_property_id: 'puan0001', rollup_property_name: 'Puan', function: 'sum' },
  },
  Puanlar: {
    id: 'puanlar1',
    name: 'Puanlar',
    type: 'rollup',
    description: '',
    rollup: { relation_property_id: 'bagli001', relation_property_name: 'Bağlı', rollup_property_id: 'puan0001', rollup_property_name: 'Puan', function: 'show_original' },
  },
  'İki kat': { id: 'iki00001', name: 'İki kat', type: 'formula', description: '', formula: { expression: 'prop("Puan") * 2' } },
  Kimlik: { id: 'kimlik01', name: 'Kimlik', type: 'unique_id', description: '', unique_id: { prefix: 'GRV' } },
  Oluşma: { id: 'olusma01', name: 'Oluşma', type: 'created_time', description: '', created_time: {} },
  Oluşturan: { id: 'olusan01', name: 'Oluşturan', type: 'created_by', description: '', created_by: {} },
  Düzenlenme: { id: 'duzenl01', name: 'Düzenlenme', type: 'last_edited_time', description: '', last_edited_time: {} },
  Düzenleyen: { id: 'duzenl02', name: 'Düzenleyen', type: 'last_edited_by', description: '', last_edited_by: {} },
  Yer: { id: 'yer00001', name: 'Yer', type: 'place', description: '', place: {} },
  'Gizli bağ': { id: 'gizli001', name: 'Gizli bağ', type: 'relation', description: '', relation: { type: 'single_property', single_property: {} } },
  'Gizli toplam': {
    id: 'gizli002',
    name: 'Gizli toplam',
    type: 'rollup',
    description: '',
    rollup: { relation_property_id: 'gizli001', relation_property_name: 'Gizli bağ', function: 'count' },
  },
};

/**
 * Notion filters that read back as written (toNotionFilter(fromNotionFilter(x)) = x): property
 * ids, option names, at most two nested groups.
 */
export const ROUND_TRIP_FILTERS: unknown[] = [
  { timestamp: 'last_edited_time', last_edited_time: { on_or_after: '2026-11-20T10:00:00.000Z' } },
  { timestamp: 'created_time', created_time: { past_week: {} } },
  {
    and: [
      { property: 'durum001', status: { equals: 'Tamamlandı' } },
      { or: [{ property: 'oncelik1', select: { equals: 'Yüksek' } }, { property: 'etiket01', multi_select: { contains: 'veri' } }] },
    ],
  },
  { property: 'durum001', status: { does_not_equal: 'Complete' } },
  { property: 'title', title: { contains: 'giriş' } },
  { property: 'notlar01', rich_text: { is_empty: true } },
  { property: 'puan0001', number: { greater_than_or_equal_to: 10 } },
  { property: 'bitti001', checkbox: { equals: true } },
  { property: 'tarih001', date: { before: '2026-12-01' } },
  { property: 'tarih001', date: { on_or_after: '2026-11-30T21:30:00.000Z' } },
  { property: 'kisi0001', people: { contains: PEOPLE.ada } },
  { property: 'dosya001', files: { is_not_empty: true } },
  { property: 'bagli001', relation: { contains: ROWS.other } },
  { property: 'bagli001', relation: { contains: { $hidden: 1 } } },
  { property: 'iki00001', formula: { number: { less_than: 30 } } },
  { property: 'iki00001', formula: { string: { contains: 'x' } } },
  { property: 'toplam01', rollup: { number: { greater_than: 3 } } },
  { property: 'puanlar1', rollup: { any: { number: { greater_than: 5 } } } },
  { property: 'puanlar1', rollup: { every: { number: { less_than: 100 } } } },
  { property: 'kimlik01', unique_id: { equals: 7 } },
  { property: 'tel00001', phone_number: { contains: '555' } },
  { property: 'adres001', url: { starts_with: 'https' } },
  { property: 'posta001', email: { ends_with: '.test' } },
  { property: 'olusma01', created_time: { after: '2026-11-01' } },
  { property: 'duzenl01', last_edited_time: { on_or_before: '2026-12-01T10:05:00.000Z' } },
  { property: 'olusan01', created_by: { contains: PEOPLE.ada } },
  { property: 'duzenl02', last_edited_by: { does_not_contain: PEOPLE.can } },
];
