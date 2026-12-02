// Invented Notion data only (Notion-Version 2025-09-03 shapes): two databases joined by a two-way
// relation ("Görevler" ↔ "Projeler"), a one-way relation, a relation to a data source outside the
// extract, rollups, formulas with Notion's property tokens, a unique id, people and files.
import type { NotionDataSource, NotionPage, NotionUser } from '../../src/transform/context';

export const DB_TASKS = 'd1000000-0000-4000-8000-000000000001';
export const DS_TASKS = 'e1000000-0000-4000-8000-000000000001';
export const DB_PROJ = 'd2000000-0000-4000-8000-000000000002';
export const DS_PROJ = 'e2000000-0000-4000-8000-000000000002';
/** A data source the integration cannot see: not in the extract. */
export const DS_OUT = 'e9000000-0000-4000-8000-000000000009';
export const ZERO = '00000000-0000-0000-0000-000000000000';

export const OPT = {
  high: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
  low: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
  /** A non-UUID option id (Notion's older short form). */
  mid: 'kXo~',
  tagA: '3b4c5d6e-7f8a-4b9c-8d0e-2f3a4b5c6d7e',
  todo: '4c5d6e7f-8a9b-4c0d-9e1f-3a4b5c6d7e8f',
  doing: '5d6e7f8a-9b0c-4d1e-8f2a-4b5c6d7e8f9a',
  done: '6e7f8a9b-0c1d-4e2f-9a3b-5c6d7e8f9a0b',
  blocked: '7f8a9b0c-1d2e-4f3a-8b4c-6d7e8f9a0b1c',
} as const;

export const USERS = {
  ayse: 'a1000000-0000-4000-8000-000000000001',
  bora: 'a2000000-0000-4000-8000-000000000002',
  bot: 'a3000000-0000-4000-8000-000000000003',
  /** Left the workspace: not in GET /v1/users, still the editor of old rows. */
  gone: 'a4000000-0000-4000-8000-000000000004',
} as const;

const text = (content: string) => ({
  type: 'text',
  text: { content, link: null },
  annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' },
  plain_text: content,
  href: null,
});

export const TASKS: NotionDataSource = {
  object: 'data_source',
  id: DS_TASKS,
  title: [text('Görevler')],
  parent: { type: 'database_id', database_id: DB_TASKS },
  properties: {
    Ad: { id: 'title', name: 'Ad', type: 'title', description: '', title: {} },
    Notlar: { id: 'nt%3Ax', name: 'Notlar', type: 'rich_text', description: '', rich_text: {} },
    Fiyat: { id: 'pr%40c', name: 'Fiyat', type: 'number', description: '', number: { format: 'euro' } },
    '① Öncelik': {
      id: 'sel1',
      name: '① Öncelik',
      type: 'select',
      description: '',
      select: {
        options: [
          { id: OPT.high, name: 'Yüksek', color: 'red', description: null },
          { id: OPT.mid, name: 'Orta', color: 'yellow', description: null },
          { id: OPT.low, name: 'Düşük', color: 'gray', description: null },
        ],
      },
    },
    '🚀 Etiket·ler': { id: 'ms1', name: '🚀 Etiket·ler', type: 'multi_select', description: '', multi_select: { options: [{ id: OPT.tagA, name: 'arayüz', color: 'purple', description: null }] } },
    Durum: {
      id: 'st1',
      name: 'Durum',
      type: 'status',
      description: '',
      status: {
        options: [
          { id: OPT.todo, name: 'Yapılacak', color: 'gray', description: null },
          { id: OPT.blocked, name: 'Engelli', color: 'red', description: null },
          { id: OPT.doing, name: 'Sürüyor', color: 'blue', description: null },
          { id: OPT.done, name: 'Bitti', color: 'green', description: null },
        ],
        groups: [
          { id: 'a0a0a0a0-0000-4000-8000-0000000000a1', name: 'To-do', color: 'gray', option_ids: [OPT.todo, OPT.blocked] },
          { id: 'a0a0a0a0-0000-4000-8000-0000000000a2', name: 'In progress', color: 'blue', option_ids: [OPT.doing] },
          { id: 'a0a0a0a0-0000-4000-8000-0000000000a3', name: 'Complete', color: 'green', option_ids: [OPT.done] },
        ],
      },
    },
    Bitti: { id: 'cb1', name: 'Bitti', type: 'checkbox', description: '', checkbox: {} },
    Tarih: { id: 'dt1', name: 'Tarih', type: 'date', description: '', date: {} },
    Web: { id: 'url1', name: 'Web', type: 'url', description: '', url: {} },
    'E-posta': { id: 'em1', name: 'E-posta', type: 'email', description: '', email: {} },
    Telefon: { id: 'ph1', name: 'Telefon', type: 'phone_number', description: '', phone_number: {} },
    Sorumlu: { id: 'pp1', name: 'Sorumlu', type: 'people', description: '', people: {} },
    Ekler: { id: 'fl1', name: 'Ekler', type: 'files', description: '', files: {} },
    Projeler: {
      id: 'rel1',
      name: 'Projeler',
      type: 'relation',
      description: '',
      relation: { database_id: DB_PROJ, data_source_id: DS_PROJ, type: 'dual_property', dual_property: { synced_property_id: 'back1', synced_property_name: 'Görevler' } },
    },
    Kaynak: { id: 'rel2', name: 'Kaynak', type: 'relation', description: '', relation: { database_id: DB_PROJ, data_source_id: DS_PROJ, type: 'single_property', single_property: {} } },
    'Proje bitti mi': {
      id: 'ru1',
      name: 'Proje bitti mi',
      type: 'rollup',
      description: '',
      rollup: { relation_property_id: 'rel1', relation_property_name: 'Projeler', rollup_property_id: 'pcb', rollup_property_name: 'Tamam', function: 'checked' },
    },
    'Pahalı mı': { id: 'fx1', name: 'Pahalı mı', type: 'formula', description: '', formula: { expression: `{{notion:block_property:pr%40c:${ZERO}:a1000000-0000-4000-8000-000000000001}} > 100` } },
    'Proje adları': {
      id: 'fx2',
      name: 'Proje adları',
      type: 'formula',
      description: '',
      formula: { expression: `{{notion:block_property:rel1:${ZERO}:x}}.map(current.{{notion:block_property:title:${DS_PROJ}:x}}).join(", ")` },
    },
    ID: { id: 'uid1', name: 'ID', type: 'unique_id', description: '', unique_id: { prefix: 'GRV' } },
    Oluşturma: { id: 'ct1', name: 'Oluşturma', type: 'created_time', description: '', created_time: {} },
    Oluşturan: { id: 'cby1', name: 'Oluşturan', type: 'created_by', description: '', created_by: {} },
    Düzenleme: { id: 'et1', name: 'Düzenleme', type: 'last_edited_time', description: '', last_edited_time: {} },
    Konum: { id: 'pl1', name: 'Konum', type: 'place', description: '', place: {} },
    Onay: { id: 'btn1', name: 'Onay', type: 'button', description: '', button: {} },
  },
};

export const PROJECTS: NotionDataSource = {
  object: 'data_source',
  id: DS_PROJ,
  title: [text('Projeler')],
  parent: { type: 'database_id', database_id: DB_PROJ },
  properties: {
    Proje: { id: 'title', name: 'Proje', type: 'title', description: '', title: {} },
    Tamam: { id: 'pcb', name: 'Tamam', type: 'checkbox', description: '', checkbox: {} },
    Görevler: {
      id: 'back1',
      name: 'Görevler',
      type: 'relation',
      description: '',
      relation: { database_id: DB_TASKS, data_source_id: DS_TASKS, type: 'dual_property', dual_property: { synced_property_id: 'rel1', synced_property_name: 'Projeler' } },
    },
    Dış: { id: 'out1', name: 'Dış', type: 'relation', description: '', relation: { database_id: 'd9000000-0000-4000-8000-000000000009', data_source_id: DS_OUT, type: 'single_property', single_property: {} } },
    'Dış sayısı': {
      id: 'outr',
      name: 'Dış sayısı',
      type: 'rollup',
      description: '',
      rollup: { relation_property_id: 'out1', relation_property_name: 'Dış', rollup_property_id: 'title', rollup_property_name: 'Ad', function: 'count' },
    },
    'Dış var mı': { id: 'outf', name: 'Dış var mı', type: 'formula', description: '', formula: { expression: `{{notion:block_property:out1:${ZERO}:x}}.length() > 0` } },
  },
};

export const ROW_ID = 'c1000000-0000-4000-8000-000000000001';
export const MIGRATED_PROJECT = 'c2000000-0000-4000-8000-000000000001';
export const UNMIGRATED_PAGE = 'c9000000-0000-4000-8000-000000000009';
export const HOSTED_URL = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/abc/plan.pdf?X-Amz-Algorithm=AWS4&X-Amz-Signature=deadbeef';

const user = (id: string) => ({ object: 'user' as const, id });
const projectRef = (n: number) => ({ id: `c2000000-0000-4000-8000-${String(n).padStart(12, '0')}` });

/** A row of Görevler as a page object reads (relation lists shortened to 25 with has_more). */
export const ROW: NotionPage = {
  object: 'page',
  id: ROW_ID,
  parent: { type: 'data_source_id', data_source_id: DS_TASKS, database_id: DB_TASKS },
  created_time: '2026-02-01T08:15:00.000Z',
  created_by: user(USERS.ayse),
  last_edited_time: '2026-03-04T10:20:00.000Z',
  last_edited_by: user(USERS.gone),
  in_trash: false,
  properties: {
    Ad: { id: 'title', type: 'title', title: [text('Menüyü bitir')] },
    Notlar: { id: 'nt%3Ax', type: 'rich_text', rich_text: [text('Kısa not')] },
    Fiyat: { id: 'pr%40c', type: 'number', number: 120 },
    '① Öncelik': { id: 'sel1', type: 'select', select: { id: OPT.high, name: 'Yüksek', color: 'red' } },
    '🚀 Etiket·ler': { id: 'ms1', type: 'multi_select', multi_select: [{ id: OPT.tagA, name: 'arayüz', color: 'purple' }] },
    Durum: { id: 'st1', type: 'status', status: { id: OPT.doing, name: 'Sürüyor', color: 'blue' } },
    Bitti: { id: 'cb1', type: 'checkbox', checkbox: false },
    Tarih: { id: 'dt1', type: 'date', date: { start: '2026-03-14T09:30:00.000+03:00', end: null, time_zone: null } },
    Web: { id: 'url1', type: 'url', url: 'https://ernation.test' },
    'E-posta': { id: 'em1', type: 'email', email: 'ayse@ernation.test' },
    Telefon: { id: 'ph1', type: 'phone_number', phone_number: '+90 555 000 00 00' },
    Sorumlu: { id: 'pp1', type: 'people', people: [user(USERS.ayse), user(USERS.bora), { object: 'user', id: USERS.bot }] },
    Ekler: {
      id: 'fl1',
      type: 'files',
      files: [
        { name: 'plan.pdf', type: 'file', file: { url: HOSTED_URL, expiry_time: '2026-12-02T09:00:00.000Z' } },
        { name: 'logo', type: 'external', external: { url: 'https://cdn.ernation.test/logo.png' } },
      ],
    },
    Projeler: { id: 'rel1', type: 'relation', relation: Array.from({ length: 25 }, (_, i) => projectRef(i + 1)), has_more: true },
    Kaynak: { id: 'rel2', type: 'relation', relation: [{ id: MIGRATED_PROJECT }, { id: UNMIGRATED_PAGE }], has_more: false },
    'Proje bitti mi': { id: 'ru1', type: 'rollup', rollup: { type: 'number', number: 3, function: 'checked' } },
    'Pahalı mı': { id: 'fx1', type: 'formula', formula: { type: 'boolean', boolean: true } },
    'Proje adları': { id: 'fx2', type: 'formula', formula: { type: 'string', string: 'A, B' } },
    ID: { id: 'uid1', type: 'unique_id', unique_id: { prefix: 'GRV', number: 7 } },
    Oluşturma: { id: 'ct1', type: 'created_time', created_time: '2026-02-01T08:15:00.000Z' },
    Oluşturan: { id: 'cby1', type: 'created_by', created_by: user(USERS.ayse) },
    Düzenleme: { id: 'et1', type: 'last_edited_time', last_edited_time: '2026-03-04T10:20:00.000Z' },
    Konum: { id: 'pl1', type: 'place', place: { lat: 41.0422, lon: 29.0083, name: 'Ofis', address: 'Beşiktaş, İstanbul', google_place_id: null } },
    Onay: { id: 'btn1', type: 'button', button: {} },
  },
};

/** Property items of Projeler on ROW: all 30 related pages. */
export const RELATION_ITEMS = Array.from({ length: 30 }, (_, i) => ({ object: 'property_item', id: 'rel1', type: 'relation', relation: projectRef(i + 1) }));

export const NOTION_USERS: NotionUser[] = [
  { object: 'user', id: USERS.ayse, type: 'person', name: 'Ayşe', avatar_url: null, person: { email: 'ayse@ernation.test' } },
  { object: 'user', id: USERS.bora, type: 'person', name: 'Bora', avatar_url: 'https://cdn.ernation.test/b.png', person: { email: 'bora.k@ernation.test' } },
  { object: 'user', id: USERS.bot, type: 'bot', name: 'Atlas', avatar_url: null, bot: {} },
];
