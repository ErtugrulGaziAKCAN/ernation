// Invented data only. A database whose schema has one property of every type (the relation
// points at the database itself, the rollup sums "Adet" over it), two people and six rows.
import type { PropertyDef, Schema } from '../../src/database';

export const DB_ID = '7c1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

export const USERS = [
  { id: 'a1b2c3d4-0000-4000-8000-000000000001', name: 'Deniz Kaya', email: 'deniz@ornek.test' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000002', name: 'Ece Yıldız', email: 'ece@ornek.test' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000003', name: 'Irmak', email: 'ilker@ornek.test' },
  { id: 'a1b2c3d4-0000-4000-8000-000000000004', name: 'Işık', email: 'isik@ornek.test' },
] as const;

export const ROW_IDS = [
  'b0000000-0000-4000-8000-000000000001',
  'b0000000-0000-4000-8000-000000000002',
  'b0000000-0000-4000-8000-000000000003',
  'b0000000-0000-4000-8000-000000000004',
  'b0000000-0000-4000-8000-000000000005',
  'b0000000-0000-4000-8000-000000000006',
] as const;

const DATE_CFG = { date_format: 'full', time_format: '24' } as const;

export const PROPS = {
  title: { id: 'title', name: 'Ad', type: 'title', config: {} },
  rich_text: { id: 'aciklama', name: 'Açıklama', type: 'rich_text', config: {} },
  number: {
    id: 'adet0001',
    name: 'Adet',
    type: 'number',
    config: { format: 'number', decimals: null, show_as: 'number', color: 'green', divide_by: 100 },
  },
  select: {
    id: 'oncelik1',
    name: 'Öncelik',
    type: 'select',
    config: {
      options: [
        { id: 'opt-yuks', name: 'Yüksek', color: 'red' },
        { id: 'opt-orta', name: 'Orta', color: 'yellow' },
        { id: 'opt-dusu', name: 'Düşük', color: 'default' },
      ],
    },
  },
  multi_select: {
    id: 'etiket01',
    name: 'Etiketler',
    type: 'multi_select',
    config: {
      options: [
        { id: 'tag-tasa', name: 'tasarım', color: 'purple' },
        { id: 'tag-yazi', name: 'yazılım', color: 'blue' },
        { id: 'tag-test', name: 'test', color: 'default' },
      ],
    },
  },
  status: {
    id: 'durum001',
    name: 'Durum',
    type: 'status',
    config: {
      options: [
        { id: 'st-basla', name: 'Başlanmadı', color: 'default' },
        { id: 'st-surer', name: 'Sürüyor', color: 'blue' },
        { id: 'st-bitti', name: 'Tamamlandı', color: 'green' },
        { id: 'st-iptal', name: 'İptal', color: 'red' },
      ],
      groups: [
        { id: 'to_do', option_ids: ['st-basla'] },
        { id: 'in_progress', option_ids: ['st-surer'] },
        { id: 'complete', option_ids: ['st-bitti', 'st-iptal'] },
      ],
      default: 'st-basla',
    },
  },
  date: { id: 'teslim01', name: 'Teslim', type: 'date', config: DATE_CFG },
  people: { id: 'sorumlu1', name: 'Sorumlu', type: 'people', config: { limit: null, notify: 'all', row_access: null } },
  files: { id: 'ekler001', name: 'Ekler', type: 'files', config: {} },
  checkbox: { id: 'onayli01', name: 'Onaylı', type: 'checkbox', config: {} },
  url: { id: 'baglanti', name: 'Bağlantı', type: 'url', config: {} },
  email: { id: 'eposta01', name: 'E-posta', type: 'email', config: {} },
  phone: { id: 'telefon1', name: 'Telefon', type: 'phone', config: {} },
  relation: { id: 'ilgili01', name: 'İlgili', type: 'relation', config: { target: DB_ID, partner: null, limit: null } },
  rollup: {
    id: 'toplam01',
    name: 'Toplam adet',
    type: 'rollup',
    config: { relation: 'ilgili01', target: 'adet0001', function: 'sum' },
  },
  formula: { id: 'tutar001', name: 'Tutar', type: 'formula', config: { expression: 'prop("Adet") * 2' } },
  unique_id: { id: 'kimlik01', name: 'Kimlik', type: 'unique_id', config: { prefix: 'GRV' } },
  created_time: { id: 'olustu01', name: 'Oluşturulma', type: 'created_time', config: DATE_CFG },
  created_by: { id: 'olustur1', name: 'Oluşturan', type: 'created_by', config: {} },
  last_edited_time: { id: 'sonduz01', name: 'Son düzenleme', type: 'last_edited_time', config: DATE_CFG },
  last_edited_by: { id: 'sonduz02', name: 'Son düzenleyen', type: 'last_edited_by', config: {} },
  place: { id: 'konum001', name: 'Konum 📍', type: 'place', config: {} },
} as const satisfies Record<PropertyDef['type'], PropertyDef>;

export const SCHEMA: Schema = { properties: Object.values(PROPS) as PropertyDef[], sub_items: null };

/** Stored row values (`pages.props`), keyed by property id. Missing keys are empty. */
export const ROWS: { id: string; title: string; props: Record<string, unknown> }[] = [
  {
    id: ROW_IDS[0],
    title: 'Ana sayfa tasarımı',
    props: {
      aciklama: [{ type: 'text', text: 'İlk taslak ', styles: {} }, { type: 'text', text: 'hazır', styles: { bold: true } }],
      adet0001: 3,
      oncelik1: 'opt-yuks',
      etiket01: ['tag-tasa', 'tag-test'],
      durum001: 'st-surer',
      teslim01: { start: '2026-12-01', end: null, tz: null },
      sorumlu1: [USERS[0].id],
      ekler001: [{ name: 'taslak.pdf', url: '/api/files/7c1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f/c0000000-0000-4000-8000-000000000001' }],
      onayli01: true,
      baglanti: 'https://ornek.test/tasarim',
      eposta01: 'deniz@ornek.test',
      telefon1: '+90 555 000 00 00',
      ilgili01: [ROW_IDS[1], ROW_IDS[2]],
      konum001: { name: 'Ofis', address: 'Moda Cad. 1, Kadıköy', lat: 40.987, lng: 29.025 },
    },
  },
  {
    id: ROW_IDS[1],
    title: 'Giriş ekranı',
    props: { adet0001: 5, oncelik1: 'opt-orta', durum001: 'st-basla', teslim01: { start: '2026-12-03T09:30', end: null, tz: 'Europe/Istanbul' } },
  },
  {
    id: ROW_IDS[2],
    title: 'Test planı',
    props: { adet0001: 2.5, etiket01: ['tag-test'], durum001: 'st-bitti', onayli01: false, sorumlu1: [USERS[1].id] },
  },
  {
    id: ROW_IDS[3],
    title: 'Yayın notları',
    props: { teslim01: { start: '2026-12-01', end: '2026-12-03', tz: null }, durum001: 'st-iptal' },
  },
  { id: ROW_IDS[4], title: 'Çeviri', props: { etiket01: ['tag-yazi'], ilgili01: [ROW_IDS[0]] } },
  { id: ROW_IDS[5], title: '', props: {} },
];
