import { expect, test } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { blocksToMarkdown } from '../../shared/src/blocks';
import { ALL_BLOCKS } from '../../shared/test/fixtures/all-blocks';
import { pdfBytes, pngBytes, wavBytes } from '../fixtures/media';
import { apiIn, joinViaUi, MEMBER, OWNER, row, secret, seedLargeDatabase, sidebar, uploadIn } from '../helpers';
import { CELLS } from './matrix';
import { COMMENT_TITLES, GUEST, LAYOUT_ROW, LONG_TEAMSPACE, MENUS_BODY, SEED_FILE, stateFile, TITLES, type Seed } from './seed';

// The sweep's one rich workspace, made once per run on the fresh local D1 of
// e2e/serve.mjs: an owner, a member and a guest; three teamspaces (open,
// closed, and one with a long name); teamspace, private and shared pages
// (one with a long title, nested children, icons); favorites; recents; two
// pages and an inline database in the trash; a pending invite; an access token; and an AI app
// connected through the OAuth consent page. Every matrix cell reuses it
// through the saved sessions (storage state) of the three people.

const REDIRECT = `http://localhost:${process.env.E2E_PORT ?? 8799}/e2e-callback`;
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');

type Page = { id: string };
type Ts = { id: string };
type Prop = { id: string; name: string; type: string; config: { options?: { id: string; name: string }[] } };
type Db = { page: { id: string }; database: { schema: { properties: Prop[] } } };

/**
 * The databases of the sweep (Plan 4 Task 10): Projeler (three projects with a budget), Görevler
 * (8 rows of every common type, a relation to Projeler, a formula and a rollup), an empty one,
 * and one the member may only view.
 */
async function seedDatabases(owner: import('@playwright/test').Page, genel: string, priv: { kind: 'private'; id: string }, memberId: string) {
  const parent = { kind: 'teamspace', id: genel };
  const create = (title: string, properties: object[], where: object = parent) => apiIn<Db>(owner, 'POST', '/api/databases', { parent: where, title, properties });
  const rows = (db: string, list: object[]) => apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/rows`, { rows: list }).then((r) => r.rows.map((x) => x.id));
  const schemaOps = (db: string, ops: object[]) => apiIn(owner, 'PATCH', `/api/databases/${db}/schema`, { ops });
  const schemaOf = async (db: string) => (await apiIn<{ database: { schema: { properties: Prop[] } } }>(owner, 'GET', `/api/databases/${db}`)).database.schema.properties;

  const projects = await create(TITLES.projects, [{ name: 'Bütçe', type: 'number', config: { format: 'lira' } }]);
  const budget = projects.database.schema.properties.find((p) => p.name === 'Bütçe')!.id;
  const [web, mobile, ads] = await rows(projects.page.id, [
    { title: 'Web sitesi', values: { [budget]: 120000 } },
    { title: 'Mobil uygulama', values: { [budget]: 250000 } },
    { title: 'Pazarlama', values: { [budget]: 40000 } },
  ]);

  const tasks = await create(TITLES.tasks, [
    { name: 'Kimlik', type: 'unique_id', config: { prefix: 'GOREV' } },
    { name: 'Durum', type: 'select', config: { options: [{ name: 'Yapılacak', color: 'gray' }, { name: 'Sürüyor', color: 'blue' }, { name: 'Bitti', color: 'green' }] } },
    { name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'Tasarım', color: 'purple' }, { name: 'Arka uç', color: 'orange' }, { name: 'Acil', color: 'red' }, { name: 'Belge', color: 'default' }] } },
    { name: 'Bitiş', type: 'date' },
    { name: 'Sorumlu', type: 'people' },
    { name: 'Puan', type: 'number', config: { show_as: 'bar', divide_by: 10, color: 'green' } },
    { name: 'İlerleme', type: 'number', config: { format: 'percent', show_as: 'ring', divide_by: 1, color: 'blue' } },
    { name: 'Tamam', type: 'checkbox' },
    { name: 'Not', type: 'rich_text' },
    { name: 'Site', type: 'url' },
    { name: 'E-posta', type: 'email' },
    { name: 'Telefon', type: 'phone' },
    { name: 'Ekler', type: 'files' },
    { name: 'Yer', type: 'place' },
    { name: 'Oluşturan', type: 'created_by' },
    // Task 11: a status with its three default options (the property menu's grouped options).
    { name: 'Aşama', type: 'status' },
  ]);
  const t = tasks.page.id;
  await schemaOps(t, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projects.page.id }, two_way: true, partner_name: 'Görevler' }, after: 'title' }]);
  let props = await schemaOf(t);
  const id = (name: string) => props.find((p) => p.name === name)!.id;
  // Plan 5b Task 8: the people in Sorumlu get `edit` on their row (the share menu and property menu screens show it).
  await schemaOps(t, [{ op: 'update', id: id('Sorumlu'), config: { row_access: 'edit' } }]);
  await schemaOps(t, [
    { op: 'add', property: { name: 'Puan × 2', type: 'formula', config: { expression: 'prop("Puan") * 2' } } },
    { op: 'add', property: { name: 'Proje sayısı', type: 'rollup', config: { relation: id('Proje'), target: 'title', function: 'count' } } },
  ]);
  props = await schemaOf(t);
  const opt = (prop: string, name: string) => props.find((p) => p.name === prop)!.config.options!.find((o) => o.name === name)!.id;
  const text = (s: string) => [{ type: 'text', text: s, styles: {} }];
  const v = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, x]) => [id(k), x]));
  const made = await rows(t, [
    { title: TITLES.taskRow, values: v({ Durum: opt('Durum', 'Sürüyor'), Etiketler: [opt('Etiketler', 'Tasarım'), opt('Etiketler', 'Acil')], Bitiş: { start: '2026-12-15', end: null, tz: null }, Sorumlu: [memberId], Puan: 7, İlerleme: 0.6, Proje: [web], Not: text('Renkler ve yazı tipi seçildi.'), Site: 'https://ornek.test/tasarim', Yer: { name: 'Ofis', address: 'Kadıköy, İstanbul', lat: null, lng: null } }) },
    { title: 'Giriş sayfası API', values: v({ Durum: opt('Durum', 'Yapılacak'), Etiketler: [opt('Etiketler', 'Arka uç')], Bitiş: { start: '2026-12-20', end: '2026-12-24', tz: null }, Puan: 4, İlerleme: 0.25, Proje: [web, mobile], 'E-posta': 'ekip@ornek.test' }) },
    { title: 'Mağaza listesi metinleri', values: v({ Durum: opt('Durum', 'Bitti'), Etiketler: [opt('Etiketler', 'Belge')], Tamam: true, Puan: 10, İlerleme: 1, Proje: [mobile], Telefon: '+90 212 555 00 00' }) },
    { title: 'Kampanya görselleri', values: v({ Durum: opt('Durum', 'Sürüyor'), Etiketler: [opt('Etiketler', 'Tasarım')], Bitiş: { start: '2026-12-10T14:30', end: null, tz: 'Europe/Istanbul' }, Puan: 6, Proje: [ads], Ekler: [{ name: 'taslak.pdf', url: 'https://ornek.test/taslak.pdf' }] }) },
    { title: 'Ödeme akışının uçtan uca testleri ve hata senaryolarının belgelenmesi', values: v({ Durum: opt('Durum', 'Yapılacak'), Etiketler: [opt('Etiketler', 'Arka uç'), opt('Etiketler', 'Belge')], Puan: 3, Not: text('Kart, havale ve iade senaryoları; zaman aşımı ve yeniden deneme davranışı ayrıca yazılacak.') }) },
    { title: 'Sunucu maliyet raporu', values: v({ Durum: opt('Durum', 'Bitti'), Tamam: true, Puan: 8, İlerleme: 1, Proje: [web] }) },
    { title: 'Bülten taslağı', values: v({ Etiketler: [opt('Etiketler', 'Belge')], Bitiş: { start: '2027-01-05', end: null, tz: null }, Proje: [ads] }) },
    { title: 'Erişilebilirlik denetimi', values: v({ Durum: opt('Durum', 'Yapılacak'), Etiketler: [opt('Etiketler', 'Tasarım'), opt('Etiketler', 'Acil')], Sorumlu: [memberId], Puan: 5, İlerleme: 0.1 }) },
  ]);

  // Task 11: Görevler's version history holds a version (the Workspace DO saves one 3 s after the
  // last change on the sweep's timings); the empty database is never changed, so it has none.
  const dbVersions = (id: string) => apiIn<{ versions: unknown[] }>(owner, 'GET', `/api/pages/${id}/history`).then((r) => r.versions.length);
  await expect.poll(() => dbVersions(t), { timeout: 30_000 }).toBeGreaterThanOrEqual(1);

  const emptyDb = await create(TITLES.emptyDb, [{ name: 'Durum', type: 'select' }, { name: 'Tarih', type: 'date' }]);

  // In the owner's private section, shared with the member to view only.
  const readonly = await create(TITLES.readonlyDb, [{ name: 'Puan', type: 'number' }, { name: 'Tamam', type: 'checkbox' }, { name: 'Etiket', type: 'select', config: { options: [{ name: 'Önemli', color: 'red' }] } }], priv);
  const ro = (name: string) => readonly.database.schema.properties.find((p) => p.name === name)!.id;
  await rows(readonly.page.id, [
    { title: 'Okunacak birinci satır', values: { [ro('Puan')]: 3, [ro('Tamam')]: true, [ro('Etiket')]: { name: 'Önemli' } } },
    { title: 'Okunacak ikinci satır', values: { [ro('Puan')]: 9 } },
  ]);
  await apiIn(owner, 'PUT', `/api/pages/${readonly.page.id}/share`, { principal: `u:${memberId}`, level: 'view' });

  // Views (Plan 5 Task 3): Görevler gets two more table views and is the member's to edit rows in
  // (edit_content: no view controls); "Görünüm taşması" holds 12 table views for the tab overflow.
  const views = (db: string, ops: object[]) => apiIn<{ views: { id: string }[] }>(owner, 'PATCH', `/api/databases/${db}/views`, { ops });
  await views(t, ['Bu hafta', 'Arşiv'].map((name) => ({ op: 'add', view: { type: 'table', name } })));
  await apiIn(owner, 'PUT', `/api/pages/${t}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  // The grants Görevler copied from Genel (its members, everyone) may give more: they stop at edit_content too.
  const grants = (await apiIn<{ grants: { principal: string; level: string }[] }>(owner, 'GET', `/api/pages/${t}/share`)).grants;
  for (const g of grants) {
    if ((g.principal.startsWith('tm:') || g.principal === 'w') && (g.level === 'edit' || g.level === 'full')) {
      await apiIn(owner, 'PUT', `/api/pages/${t}/share`, { principal: g.principal, level: 'edit_content' });
    }
  }
  const overflow = await create(TITLES.viewsOverflow, [{ name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }, { name: 'Kapalı', color: 'gray' }] } }]);
  await rows(overflow.page.id, [{ title: 'Birinci kayıt' }, { title: 'İkinci kayıt' }]);
  const first = (await apiIn<{ database: { views: { id: string }[] } }>(owner, 'GET', `/api/databases/${overflow.page.id}`)).database.views[0]!.id;
  const names = ['Bu hafta', 'Gelecek hafta', 'Benim görevlerim', 'Tamamlananlar', 'Engellenenler', 'Yüksek öncelik', 'Tasarım', 'Arka uç', 'Belgeler', 'Taslaklar', 'Arşiv'];
  await views(overflow.page.id, [{ op: 'update', id: first, patch: { name: 'Tüm kayıtlar' } }, ...names.map((name) => ({ op: 'add', view: { type: 'table', name } }))]);

  // Charts (Plan 5 Task 7): Görevler's "Durum grafiği" by Aşama, and "Grafik denemesi" with one
  // chart view per sweep screen, so no screen changes another's view.
  const taskChart = (await views(t, [{ op: 'add', view: { type: 'chart', name: 'Durum grafiği', group_by: { property: id('Aşama') } } }])).views.at(-1)!.id;
  const charts = await create(TITLES.charts, [
    { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }, { name: 'Sürüyor', color: 'orange' }, { name: 'Kapalı', color: 'green' }] } },
    { name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'Tasarım', color: 'purple' }, { name: 'Arka uç', color: 'red' }] } },
    { name: 'Sayı', type: 'number' },
  ]);
  const c = charts.page.id;
  const cp = (name: string) => charts.database.schema.properties.find((p) => p.name === name)!.id;
  const co = (prop: string, name: string) => (charts.database.schema.properties.find((p) => p.name === prop) as Prop).config.options!.find((o) => o.name === name)!.id;
  await rows(c, [
    ['Ana sayfa', 'Açık', ['Tasarım'], 12], ['Ödeme', 'Sürüyor', ['Arka uç'], 30], ['Arama', 'Sürüyor', ['Tasarım', 'Arka uç'], 18],
    ['Bildirimler', 'Kapalı', [], 7], ['Profil', 'Açık', ['Arka uç'], 21], ['Raporlar', 'Kapalı', ['Tasarım'], 9],
  ].map(([title, durum, tags, sayi]) => ({ title, values: { [cp('Durum')]: co('Durum', durum as string), [cp('Etiketler')]: (tags as string[]).map((x) => co('Etiketler', x)), [cp('Sayı')]: sayi } })));
  const x = { property: cp('Durum') };
  const chart = (kind: string, more: object = {}) => ({ kind, y: { fn: 'count', property: 'title' }, colors: 'auto', title: null, data_labels: true, hide_empty: true, legend: true, ...more });
  const chartIds = (
    await views(c, [
      { op: 'add', view: { type: 'chart', name: 'Dikey', group_by: x, chart: chart('bar_v', { title: 'Durumlara göre görevler' }) } },
      { op: 'add', view: { type: 'chart', name: 'Yatay', group_by: x, chart: chart('bar_h') } },
      { op: 'add', view: { type: 'chart', name: 'Çizgi', group_by: x, chart: chart('line', { y: { fn: 'sum', property: cp('Sayı') } }) } },
      { op: 'add', view: { type: 'chart', name: 'Halka', group_by: x, chart: chart('donut') } },
      { op: 'add', view: { type: 'chart', name: 'Sayı', group_by: x, chart: chart('number', { y: { fn: 'sum', property: cp('Sayı') } }) } },
      { op: 'add', view: { type: 'chart', name: 'Yığılmış', group_by: x, sub_group_by: { property: cp('Etiketler') }, chart: chart('bar_v') } },
      { op: 'add', view: { type: 'chart', name: 'Boş', group_by: x, filter: { property: cp('Sayı'), condition: 'greater_than', value: 1000 }, chart: chart('bar_v') } },
      { op: 'add', view: { type: 'chart', name: 'Eksensiz', group_by: null, chart: chart('bar_v') } },
    ])
  ).views.slice(-8).map((v) => v.id);
  const chartKeys = ['vertical', 'horizontal', 'line', 'donut', 'number', 'stacked', 'empty', 'noAxis'] as const;

  // The full table (Plan 5 Task 5): "Tablo denemesi" with sub-items on and a table view per sweep
  // screen (wrapped, frozen, grouped, calculations), and "Büyük tablo" of 3,000 rows.
  const demo = await create(TITLES.tableDemo, [
    { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }, { name: 'Sürüyor', color: 'orange' }, { name: 'Kapalı', color: 'green' }] } },
    { name: 'Sayı', type: 'number' },
    { name: 'Metin', type: 'rich_text' },
    { name: 'Tarih', type: 'date' },
    { name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'Tasarım', color: 'purple' }, { name: 'Arka uç', color: 'red' }] } },
    { name: 'Puan', type: 'number' },
    { name: 'Not', type: 'rich_text' },
    { name: 'Site', type: 'url' },
  ]);
  const d = demo.page.id;
  await schemaOps(d, [{ op: 'sub_items', on: true }]);
  const demoSchema = (await apiIn<{ database: { schema: { properties: Prop[]; sub_items: { parent: string } } } }>(owner, 'GET', `/api/databases/${d}`)).database.schema;
  const dp = (name: string) => demoSchema.properties.find((p) => p.name === name)!.id;
  const dopt = (prop: string, name: string) => demoSchema.properties.find((p) => p.name === prop)!.config.options!.find((o) => o.name === name)!.id;
  const durumlar = ['Açık', 'Sürüyor', 'Kapalı'];
  const demoRows = await rows(
    d,
    ['Ana sayfa', 'Ödeme akışı', 'Arama', 'Bildirimler', 'Profil', 'Raporlar', 'Ayarlar', 'Yardım'].map((title, i) => ({
      title,
      values: {
        [dp('Durum')]: dopt('Durum', durumlar[i % 3]!),
        [dp('Sayı')]: (i + 1) * 5,
        [dp('Metin')]: text(i === 0 ? 'Uzun bir açıklama: renkler, yazı tipi, boşluklar ve bileşenler bu satırda birlikte anlatılıyor.' : `Kısa not ${i + 1}`),
        [dp('Etiketler')]: i % 2 ? [dopt('Etiketler', 'Tasarım')] : [dopt('Etiketler', 'Arka uç')],
        [dp('Puan')]: i,
      },
    })),
  );
  await rows(d, [
    { title: 'Ana sayfa metinleri', values: { [demoSchema.sub_items.parent]: [demoRows[0]!], [dp('Durum')]: dopt('Durum', 'Açık'), [dp('Sayı')]: 2 } },
    { title: 'Ana sayfa görselleri', values: { [demoSchema.sub_items.parent]: [demoRows[0]!], [dp('Durum')]: dopt('Durum', 'Sürüyor'), [dp('Sayı')]: 3 } },
  ]);
  const tableIds = (
    await views(d, [
      { op: 'add', view: { type: 'table', name: 'Sarılı', table: { wrap: true, vertical_lines: true, frozen: 1, sub_items: 'nested' } } },
      { op: 'add', view: { type: 'table', name: 'Donmuş', table: { wrap: false, vertical_lines: true, frozen: 2, sub_items: 'nested' } } },
      { op: 'add', view: { type: 'table', name: 'Gruplu', group_by: { property: dp('Durum') }, calculations: { [dp('Sayı')]: 'sum' } } },
      { op: 'add', view: { type: 'table', name: 'Hesaplı', calculations: { [dp('Sayı')]: 'sum', title: 'count', [dp('Durum')]: 'count_values' } } },
    ])
  ).views.slice(-4).map((v) => v.id);
  const bigTable = await seedLargeDatabase(owner, { kind: 'teamspace', id: genel }, 3000);

  // Boards and lists (Plan 5 Task 6, F22): Görevler's board "Pano" (by Aşama, its rows spread over
  // the stages) and list "Liste"; "Pano denemesi" with a board or list view per sweep screen
  // (covers, bodies and an image for the card previews; changed by no screen); and a board on
  // Okuma Tablosu, which the member may only view.
  const setValues = (row: string, values: object) => apiIn(owner, 'PATCH', `/api/pages/${row}/properties`, { values });
  for (const [i, stage] of [[1, 'Sürüyor'], [2, 'Tamamlandı'], [3, 'Sürüyor'], [5, 'Tamamlandı']] as const) await setValues(made[i]!, { [id('Aşama')]: opt('Aşama', stage) });
  const [taskBoard, taskList] = (
    await views(t, [
      { op: 'add', view: { type: 'board', name: 'Pano', group_by: { property: id('Aşama') } } },
      { op: 'add', view: { type: 'list', name: 'Liste' } },
    ])
  ).views.slice(-2).map((x) => x.id);
  const boardDb = await create(TITLES.boardDemo, [
    { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }, { name: 'Sürüyor', color: 'orange' }, { name: 'Kapalı', color: 'green' }, { name: 'Beklemede', color: 'default' }] } },
    { name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'Tasarım', color: 'purple' }, { name: 'Arka uç', color: 'red' }] } },
    { name: 'Sayı', type: 'number' },
    { name: 'Sorumlu', type: 'people' },
    { name: 'Görsel', type: 'files' },
  ]);
  const bd = boardDb.page.id;
  const bp = (name: string) => boardDb.database.schema.properties.find((p) => p.name === name)!.id;
  const bo = (prop: string, name: string) => boardDb.database.schema.properties.find((p) => p.name === prop)!.config.options!.find((o) => o.name === name)!.id;
  const boardRows = await rows(
    bd,
    [
      ['Ana sayfa yeniden tasarımı', 'Açık', ['Tasarım'], 8, true],
      ['Ödeme servisi', 'Sürüyor', ['Arka uç'], 13, false],
      ['Kampanya afişi', 'Sürüyor', ['Tasarım'], 5, true],
      ['Arama dizini', 'Kapalı', ['Arka uç', 'Tasarım'], 3, false],
      ['Bülten metni', 'Açık', [], 2, false],
      ['Yedekleme denetimi', 'Beklemede', ['Arka uç'], 1, true],
      ['Mobil menü', 'Kapalı', ['Tasarım'], 5, false],
    ].map(([title, durum, tags, sayi, mine]) => ({
      title,
      values: { [bp('Durum')]: bo('Durum', durum as string), [bp('Etiketler')]: (tags as string[]).map((x) => bo('Etiketler', x)), [bp('Sayı')]: sayi, [bp('Sorumlu')]: mine ? [memberId] : [] },
    })),
  );
  // Covers: a gradient, a colour and an uploaded image; an image in Görsel; bodies for content previews.
  await apiIn(owner, 'PATCH', `/api/pages/${boardRows[0]!}`, { cover: 'gradient:1' });
  await apiIn(owner, 'PATCH', `/api/pages/${boardRows[1]!}`, { cover: 'color:teal' });
  const coverUrl = await uploadIn(owner, boardRows[2]!, 'afis.png', 'image/png', pngBytes(64, 40, [200, 120, 60]));
  await apiIn(owner, 'PATCH', `/api/pages/${boardRows[2]!}`, { cover: `file:${coverUrl.split('/').slice(-2).join('/')}` });
  const imageUrl = await uploadIn(owner, boardRows[3]!, 'dizin.png', 'image/png', pngBytes(64, 40, [60, 140, 90]));
  await setValues(boardRows[3]!, { [bp('Görsel')]: [{ name: 'dizin.png', url: imageUrl }] });
  for (const [i, md] of [
    [0, '## Hedef\n\nYeni ana sayfa **daha sade** olacak; renkler ve yazı tipi seçildi.\n\n- Üst menü\n- Kahraman görseli'],
    [1, 'Ödeme servisi için `retry` davranışı ve zaman aşımları yazılacak.'],
    [4, '# Bülten\n\nBu ayın öne çıkanları ve ekipten haberler.'],
  ] as const) {
    await apiIn(owner, 'PUT', `/api/pages/${boardRows[i]!}/content`, { mode: 'replace', markdown: md });
  }
  const durumBy = { property: bp('Durum') };
  const board = (name: string, more: object = {}) => ({ op: 'add', view: { type: 'board', name, group_by: durumBy, ...more } });
  const cardSettings = (preview: string, size = 'medium') => ({ board: { preview, files_property: null, size, fit_image: false, column_calc: { fn: 'count', property: 'title' } } });
  const boardKeys = ['colored', 'content', 'cover', 'large', 'swimlanes', 'hidden', 'ungrouped', 'listGrouped'] as const;
  const boardIds = (
    await views(bd, [
      board('Renkli', { ...cardSettings('none'), group_settings: { hidden: [], hide_empty: false, sort: 'manual', manual: [], colored: true } }),
      board('İçerik', cardSettings('content')),
      board('Kapak', cardSettings('cover')),
      board('Büyük kartlar', cardSettings('cover', 'large')),
      board('Kulvarlar', { ...cardSettings('none'), sub_group_by: { property: bp('Etiketler') } }),
      board('Gizli gruplu', { ...cardSettings('none'), group_settings: { hidden: [bo('Durum', 'Kapalı')], hide_empty: false, sort: 'manual', manual: [], colored: true } }),
      { op: 'add', view: { type: 'board', name: 'Gruplanmamış', group_by: null } },
      { op: 'add', view: { type: 'list', name: 'Gruplu liste', group_by: durumBy } },
    ])
  ).views.slice(-boardKeys.length).map((x) => x.id);
  const roEtiket = readonly.database.schema.properties.find((p) => p.name === 'Etiket')!.id;
  const readonlyBoard = (await views(readonly.page.id, [{ op: 'add', view: { type: 'board', name: 'Pano', group_by: { property: roEtiket } } }])).views.at(-1)!.id;

  // The calendar (Plan 5 Task 13): Görevler's "Takvim" by Bitiş, its rows dated in the month the
  // sweep runs in (the calendar opens on today's month): five rows on the 3rd (one at 14:30), a
  // 3-day range from the second Saturday across the week's edge, two rows with no date.
  const now = new Date();
  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const on = (d: number) => `${month}-${String(d).padStart(2, '0')}`;
  const saturday = [8, 9, 10, 11, 12, 13, 14].find((d) => new Date(now.getFullYear(), now.getMonth(), d).getDay() === 6)!;
  const bitis = id('Bitiş');
  const dates: (object | null)[] = [
    { start: on(3), end: null, tz: null },
    { start: on(saturday), end: on(saturday + 2), tz: null },
    { start: on(3), end: null, tz: null },
    { start: `${on(3)}T14:30`, end: null, tz: 'Europe/Istanbul' },
    null,
    { start: on(3), end: null, tz: null },
    null,
    { start: on(3), end: null, tz: null },
  ];
  for (const [i, value] of dates.entries()) await apiIn(owner, 'PATCH', `/api/pages/${made[i]!}/properties`, { values: { [bitis]: value } });
  const taskCalendar = (await views(t, [{ op: 'add', view: { type: 'calendar', name: 'Takvim', calendar: { date_property: bitis, mode: 'month', show_weekends: true } } }])).views.at(-1)!.id;
  // "Takvim denemesi", in the owner's private section and shared with the member to view only (as
  // Okuma Tablosu): a calendar per screen (by Tarih, weekdays only, and one with no date property chosen yet).
  const calDemo = await create(
    TITLES.calendarDemo,
    [
      { name: 'Tarih', type: 'date' },
      { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }, { name: 'Sürüyor', color: 'orange' }, { name: 'Kapalı', color: 'green' }] } },
    ],
    priv,
  );
  const cd = calDemo.page.id;
  const calProp = (name: string) => calDemo.database.schema.properties.find((p) => p.name === name)!;
  const tarihId = calProp('Tarih').id;
  const cdo = (name: string) => calProp('Durum').config.options!.find((o) => o.name === name)!.id;
  await rows(cd, [
    ['Planlama toplantısı', on(4), null, 'Açık'], ['Tasarım incelemesi', on(4), null, 'Sürüyor'], ['Sürüm hazırlığı', on(16), on(18), 'Sürüyor'],
    ['Müşteri görüşmesi', on(21), null, 'Kapalı'], ['Haftalık rapor', on(25), null, 'Açık'], ['Tarihi belirsiz iş', null, null, 'Açık'],
  ].map(([title, start, end, durum]) => ({ title, values: { ...(start ? { [tarihId]: { start, end, tz: null } } : {}), [calProp('Durum').id]: cdo(durum as string) } })));
  const calIds = (
    await views(cd, [
      { op: 'add', view: { type: 'calendar', name: 'Takvim', calendar: { date_property: tarihId, mode: 'month', show_weekends: true } } },
      { op: 'add', view: { type: 'calendar', name: 'İş günleri', calendar: { date_property: tarihId, mode: 'month', show_weekends: false } } },
      { op: 'add', view: { type: 'calendar', name: 'Tarih seçilmemiş', calendar: { date_property: null, mode: 'month', show_weekends: true } } },
    ])
  ).views.slice(-3).map((v) => v.id);
  await apiIn(owner, 'PUT', `/api/pages/${cd}/share`, { principal: `u:${memberId}`, level: 'view' });
  // The peek and the row page layout (Plan 5 Task 9): "Satır düzeni" with a layout (Durum pinned,
  // two sections, Metin hidden when empty, Proje as a table), a side and a center view; "Kilitli
  // tablo", locked. Changed by no screen.
  const layoutDb = await create(TITLES.rowLayout, [
    { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }, { name: 'Sürüyor', color: 'orange' }, { name: 'Kapalı', color: 'green' }] } },
    { name: 'Sayı', type: 'number' },
    { name: 'Metin', type: 'rich_text' },
    { name: 'Tarih', type: 'date' },
    { name: 'Site', type: 'url' },
  ]);
  const ld = layoutDb.page.id;
  await schemaOps(ld, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projects.page.id } } }]);
  const layoutSchema = await schemaOf(ld);
  const lp = (name: string) => layoutSchema.find((p) => p.name === name)!.id;
  const lopt = (name: string) => layoutSchema.find((p) => p.name === 'Durum')!.config.options!.find((o) => o.name === name)!.id;
  const layoutRows = await rows(ld, [
    { title: LAYOUT_ROW, values: { [lp('Durum')]: lopt('Sürüyor'), [lp('Sayı')]: 42, [lp('Tarih')]: { start: '2026-12-18', end: null, tz: null }, [lp('Site')]: 'https://ornek.test/inceleme', [lp('Proje')]: [web, mobile, ads] } },
    { title: 'Bileşen kütüphanesi', values: { [lp('Durum')]: lopt('Açık'), [lp('Sayı')]: 7, [lp('Metin')]: text('Düğmeler, alanlar ve menüler.'), [lp('Proje')]: [web] } },
    { title: 'Erişilebilirlik notları', values: { [lp('Durum')]: lopt('Kapalı'), [lp('Sayı')]: 3 } },
  ]);
  await apiIn(owner, 'PATCH', `/api/databases/${ld}/layout`, {
    layout: {
      pinned: [lp('Durum')],
      sections: [
        { id: 'ayrinti', name: 'Ayrıntılar', properties: [lp('Sayı'), lp('Tarih')] },
        { id: 'baglanti', name: 'Bağlantılar', properties: [lp('Proje'), lp('Site')] },
      ],
      visibility: { [lp('Metin')]: 'hide_empty' },
      relations: { [lp('Proje')]: 'table' },
    },
  });
  const layoutSide = (await apiIn<{ database: { views: { id: string }[] } }>(owner, 'GET', `/api/databases/${ld}`)).database.views[0]!.id;
  const layoutCenter = (await views(ld, [{ op: 'add', view: { type: 'table', name: 'Orta', open_in: 'center' } }])).views.at(-1)!.id;
  const lockedDb = await create(TITLES.lockedDb, [{ name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }] } }, { name: 'Sayı', type: 'number' }]);
  await rows(lockedDb.page.id, [{ title: 'Kilitli satır', values: {} }, { title: 'İkinci kilitli satır', values: {} }]);
  await apiIn(owner, 'PATCH', `/api/pages/${lockedDb.page.id}`, { locked: true });

  // Forms (Plan 5 Task 8): in the owner's private section, shared with the member to view only, so
  // the member gets the form to fill and the owner its builder. "Talep formu" asks the title, Durum
  // (required), "Neden?" (shown when Durum is Engelli) and Öncelik.
  const forms = await create(
    TITLES.forms,
    [
      {
        name: 'Durum',
        type: 'status',
        config: {
          options: [
            { id: 'bsl', name: 'Başlanmadı', color: 'default' },
            { id: 'sry', name: 'Sürüyor', color: 'blue' },
            { id: 'eng', name: 'Engelli', color: 'red' },
            { id: 'tmm', name: 'Tamamlandı', color: 'green' },
          ],
          groups: [{ id: 'to_do', option_ids: ['bsl'] }, { id: 'in_progress', option_ids: ['sry', 'eng'] }, { id: 'complete', option_ids: ['tmm'] }],
          default: 'bsl',
        },
      },
      { name: 'Neden?', type: 'rich_text' },
      { name: 'Öncelik', type: 'select', config: { options: [{ name: 'Yüksek', color: 'red' }, { name: 'Normal', color: 'default' }] } },
    ],
    priv,
  );
  const fp = (name: string) => forms.database.schema.properties.find((p) => p.name === name)!.id;
  const question = (property: string, more: object = {}) => ({ property, label: null, description: null, required: false, show_if: null, ...more });
  const formView = (
    await views(forms.page.id, [
      {
        op: 'add',
        view: {
          type: 'form',
          name: 'Talep formu',
          form: {
            title: 'Talep formu',
            description: 'Ekip için yeni bir talep açın; durumu engelliyse nedenini yazın.',
            questions: [
              question('title', { label: 'Talep' }),
              question(fp('Durum'), { required: true }),
              question(fp('Neden?'), { description: 'Neyi bekliyorsunuz?', show_if: { property: fp('Durum'), any_of: ['eng'] } }),
              question(fp('Öncelik')),
            ],
            submit_label: null,
            confirmation: null,
          },
        },
      },
    ])
  ).views.at(-1)!.id;
  await apiIn(owner, 'PUT', `/api/pages/${forms.page.id}/share`, { principal: `u:${memberId}`, level: 'view' });

  // The gallery (Plan 5 Task 12): Görevler's "Galeri" (page content previews; two rows with a body,
  // three with a cover, one with an image in Ekler), "Galeri denemesi" with a gallery view per sweep
  // screen (changed by no screen), and a gallery view of the member's read-only table.
  const putBody = (id: string, markdown: string) => apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
  const setCover = (id: string, cover: string) => apiIn(owner, 'PATCH', `/api/pages/${id}`, { cover });
  const fileRef = (url: string) => `file:${url.slice('/api/files/'.length)}`;
  await putBody(made[1]!, '## API planı\n\nGiriş ve oturum uçları.\n\n- Token yenileme\n- Hata kodları');
  await putBody(made[5]!, 'Aylık maliyet tablosu ve öneriler.');
  await setCover(made[2]!, 'color:green');
  await setCover(made[6]!, 'gradient:2');
  await setCover(made[7]!, fileRef(await uploadIn(owner, made[7]!, 'kapak.png', 'image/png', pngBytes(600, 240, [90, 140, 200]))));
  const chartImage = await uploadIn(owner, made[5]!, 'grafik.png', 'image/png', pngBytes(320, 200, [200, 150, 60]));
  await apiIn(owner, 'PATCH', `/api/pages/${made[5]}/properties`, { values: { [id('Ekler')]: [{ name: 'grafik.png', url: chartImage }] } });
  const taskGallery = (await views(t, [{ op: 'add', view: { type: 'gallery', name: 'Galeri' } }])).views.at(-1)!.id;

  const galleryDb = await create(TITLES.galleryDemo, [
    { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }, { name: 'Sürüyor', color: 'orange' }, { name: 'Kapalı', color: 'green' }] } },
    { name: 'Sayı', type: 'number' },
    { name: 'Görseller', type: 'files' },
  ]);
  const gd = galleryDb.page.id;
  const gp = (name: string) => galleryDb.database.schema.properties.find((p) => p.name === name)!.id;
  const gopt = (name: string) => (galleryDb.database.schema.properties.find((p) => p.name === 'Durum') as Prop).config.options!.find((o) => o.name === name)!.id;
  const galleryRows = await rows(
    gd,
    ['Ana sayfa', 'Ödeme', 'Arama', 'Bildirimler', 'Profil', 'Raporlar'].map((title, i) => ({ title, values: { [gp('Durum')]: gopt(durumlar[i % 3]!), [gp('Sayı')]: (i + 1) * 3 } })),
  );
  const covers = ['color:blue', 'gradient:1', null, 'color:orange', null, 'gradient:4'];
  for (const [i, cover] of covers.entries()) if (cover) await setCover(galleryRows[i]!, cover);
  await setCover(galleryRows[2]!, fileRef(await uploadIn(owner, galleryRows[2]!, 'arama.png', 'image/png', pngBytes(480, 300, [120, 170, 140]))));
  for (const [i, [w, h, rgb]] of ([[480, 200, [64, 128, 192]], [120, 300, [192, 96, 64]], [300, 300, [96, 160, 96]]] as const).entries()) {
    const url = await uploadIn(owner, galleryRows[i]!, `gorsel-${i + 1}.png`, 'image/png', pngBytes(w, h, [...rgb] as [number, number, number]));
    await apiIn(owner, 'PATCH', `/api/pages/${galleryRows[i]}/properties`, { values: { [gp('Görseller')]: [{ name: 'notlar.pdf', url: 'https://ornek.test/notlar.pdf' }, { name: `gorsel-${i + 1}.png`, url }] } });
  }
  await putBody(galleryRows[3]!, '# Bildirim kuralları\n\nE-posta ve uygulama içi bildirimler.\n\n- [ ] Sessiz saatler');
  await putBody(galleryRows[4]!, 'Profil fotoğrafı, ad ve dil seçimi.');
  const shownCards = { hidden: [gp('Görseller')] };
  const galleryIds = (
    await views(gd, [
      { op: 'add', view: { type: 'gallery', name: 'Kapak', ...shownCards, gallery: { preview: 'cover' } } },
      { op: 'add', view: { type: 'gallery', name: 'Dosyalar', hidden: [gp('Sayı'), gp('Görseller')], gallery: { preview: 'files', files_property: gp('Görseller'), fit_image: true } } },
      { op: 'add', view: { type: 'gallery', name: 'Küçük', hidden: [gp('Sayı'), gp('Görseller')], gallery: { preview: 'cover', size: 'small' } } },
      { op: 'add', view: { type: 'gallery', name: 'Büyük', ...shownCards, gallery: { preview: 'content', size: 'large' } } },
      { op: 'add', view: { type: 'gallery', name: 'Başlıksız', ...shownCards, gallery: { preview: 'cover', show_title: false } } },
      { op: 'add', view: { type: 'gallery', name: 'Gruplu', ...shownCards, group_by: { property: gp('Durum') }, gallery: { preview: 'none' } } },
      { op: 'add', view: { type: 'gallery', name: 'Boş', filter: { property: gp('Sayı'), condition: 'greater_than', value: 1000 } } },
    ])
  ).views.slice(-7).map((v) => v.id);
  const galleryKeys = ['cover', 'files', 'small', 'large', 'noTitle', 'grouped', 'empty'] as const;
  const readonlyGallery = (await views(readonly.page.id, [{ op: 'add', view: { type: 'gallery', name: 'Galeri', hidden: [], gallery: { preview: 'none' } } }])).views.at(-1)!.id;

  // Database templates (Plan 6 Task 8): Görevler gains "Toplantı" (Durum Sürüyor, Sorumlu "Ben",
  // Bitiş "Bugün", a to-do body), set as its default; "Şablon denemesi" holds one template and a
  // row with an empty body (the empty row's template list). Changed by no screen.
  const template = async (db: string, title: string, values: Record<string, unknown>, body: string) => {
    const made = (await apiIn<{ template: { id: string } }>(owner, 'POST', `/api/databases/${db}/templates`, { title })).template.id;
    if (Object.keys(values).length) await apiIn(owner, 'PATCH', `/api/pages/${made}/properties`, { values });
    await apiIn(owner, 'PUT', `/api/pages/${made}/content`, { mode: 'replace', markdown: body });
    return made;
  };
  const taskTemplate = await template(t, TITLES.taskTemplate, v({ Durum: opt('Durum', 'Sürüyor'), Sorumlu: ['@me'], Bitiş: { start: '@today', end: null, tz: null } }), '- [ ] Gündem\n- [ ] Kararlar');
  await apiIn(owner, 'PUT', `/api/databases/${t}/default-template`, { template: taskTemplate });
  const templateDemo = await create(TITLES.templateDemo, [{ name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }] } }]);
  await template(templateDemo.page.id, 'Haftalık rapor', {}, '## Bu hafta\n\n- [ ] Özet');
  const [emptyTemplateRow] = await rows(templateDemo.page.id, [{ title: TITLES.emptyTemplateRow }]);

  return {
    taskTemplate,
    templateDemo: templateDemo.page.id,
    emptyTemplateRow: emptyTemplateRow!,
    tasks: t,
    projects: projects.page.id,
    emptyDb: emptyDb.page.id,
    readonlyDb: readonly.page.id,
    taskRow: made[0]!,
    taskProps: Object.fromEntries(props.map((p) => [p.name, p.id])),
    viewsOverflow: overflow.page.id,
    taskChart,
    charts: c,
    chartViews: Object.fromEntries(chartKeys.map((k, i) => [k, chartIds[i]!])) as Record<(typeof chartKeys)[number], string>,
    tableDemo: d,
    tableViews: { wrapped: tableIds[0]!, frozen: tableIds[1]!, grouped: tableIds[2]!, calculations: tableIds[3]! },
    bigTable,
    taskBoard: taskBoard!,
    taskList: taskList!,
    boardDemo: bd,
    boardViews: Object.fromEntries(boardKeys.map((k, i) => [k, boardIds[i]!])) as Seed['boardViews'],
    readonlyBoard,
    taskCalendar,
    calendarDemo: cd,
    calendarViews: { month: calIds[0]!, weekdays: calIds[1]!, noDate: calIds[2]! },
    calendarMonth: month,
    rowLayout: ld,
    layoutRows,
    layoutViews: { side: layoutSide, center: layoutCenter },
    lockedDb: lockedDb.page.id,
    forms: forms.page.id,
    formView,
    taskGallery,
    galleryDemo: gd,
    galleryViews: Object.fromEntries(galleryKeys.map((k, i) => [k, galleryIds[i]!])) as Record<(typeof galleryKeys)[number], string>,
    readonlyGallery,
  };
}

/**
 * Databases inside pages (Plan 5 Task 10): "Proje Özeti" with an inline database (three rows, a
 * table view and a board view "Pano") and a linked view of Görevler; "Erişimsiz Özet" with a linked
 * view of a database in Kapalı Ekip; "Çöp Özeti" with an inline database in the trash; "Başka
 * Sayfa" holding Yol Haritası's own block although it lives in Proje Özeti.
 */
async function seedInline(owner: import('@playwright/test').Page, genel: string, closed: string, tasks: string) {
  const page = async (title: string, icon?: string) =>
    (await apiIn<{ page: Page }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: genel }, title, ...(icon ? { icon } : {}) })).page.id;
  const blocks = (id: string, list: object[]) => apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', blocks: list });
  const text = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] });
  const link = (host: string, database: string) =>
    apiIn<{ link: { id: string; block: string } }>(owner, 'POST', '/api/linked-views', { host, block: crypto.randomUUID(), database }).then((r) => r.link);

  const summary = await page(TITLES.projectSummary, '🗺️');
  const roadmap = await apiIn<Db>(owner, 'POST', '/api/databases', {
    parent: { kind: 'page', id: summary },
    title: 'Yol Haritası',
    inline: true,
    subpage_block: false,
    properties: [
      { name: 'Aşama', type: 'select', config: { options: [{ name: 'Planlandı', color: 'gray' }, { name: 'Sürüyor', color: 'blue' }, { name: 'Bitti', color: 'green' }] } },
      { name: 'Not', type: 'rich_text' },
    ],
  });
  const rm = roadmap.page.id;
  const props = roadmap.database.schema.properties;
  const stage = props.find((p) => p.name === 'Aşama')!;
  const option = (name: string) => stage.config.options!.find((o) => o.name === name)!.id;
  const note = props.find((p) => p.name === 'Not')!.id;
  await apiIn(owner, 'POST', `/api/databases/${rm}/rows/import`, {
    rows: [
      ['Keşif görüşmeleri', 'Bitti', 'Beş müşteriyle konuşuldu.'],
      ['Tasarım taslağı', 'Sürüyor', 'İlk ekranlar hazır.'],
      ['Beta sürümü', 'Planlandı', 'Ocak sonu hedefleniyor.'],
    ].map(([title, s, n]) => ({ title, values: { [stage.id]: option(s!), [note]: [{ type: 'text', text: n, styles: {} }] } })),
  });
  await apiIn(owner, 'PATCH', `/api/databases/${rm}/views`, { ops: [{ op: 'add', view: { type: 'board', name: 'Pano', group_by: { property: stage.id } } }] });
  const tasksLink = await link(summary, tasks);
  await blocks(summary, [
    text('Çeyrek hedefleri ve görevler bir arada.'),
    { type: 'database', props: { databaseId: rm, linkId: '' } },
    text('Ekibin görevleri:'),
    { id: tasksLink.block, type: 'database', props: { databaseId: tasks, linkId: tasksLink.id } },
  ]);

  const hidden = await apiIn<Db>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: closed }, title: 'Kapalı Bütçe' });
  const noAccess = await page(TITLES.noAccessSummary);
  const hiddenLink = await link(noAccess, hidden.page.id);
  await blocks(noAccess, [text('Bütçe özeti aşağıda.'), { id: hiddenLink.block, type: 'database', props: { databaseId: hidden.page.id, linkId: hiddenLink.id } }]);

  const trashedSummary = await page(TITLES.trashedSummary);
  const old = await apiIn<Db>(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: trashedSummary }, title: 'Eski Liste', inline: true, subpage_block: false });
  await blocks(trashedSummary, [text('Eski liste kaldırıldı.'), { type: 'database', props: { databaseId: old.page.id, linkId: '' } }]);
  await apiIn(owner, 'DELETE', `/api/pages/${old.page.id}`);

  const elsewhere = await page(TITLES.elsewhere);
  await blocks(elsewhere, [text('Buraya yapıştırılan blok:'), { type: 'database', props: { databaseId: rm, linkId: '' } }]);

  return { projectSummary: summary, roadmap: rm, noAccessSummary: noAccess, trashedSummary, elsewhere };
}

test('seed the sweep workspace', async ({ browser }) => {
  // "Büyük tablo" (Plan 5 Task 5): 3,000 rows in 150 calls.
  test.setTimeout(360_000);
  const ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const owner = await ctx.newPage();
  await owner.goto('/login');
  const boot = await apiIn<{ url: string }>(owner, 'POST', '/auth/invite', { email: OWNER.email }, { 'x-bootstrap': secret() });
  await joinViaUi(owner, boot.url, OWNER);

  const ts = async (name: string, access: 'open' | 'closed') => (await apiIn<{ teamspace: Ts }>(owner, 'POST', '/api/teamspaces', { name, access })).teamspace.id;
  const genel = await ts('Genel', 'open');
  const closed = await ts('Kapalı Ekip', 'closed');
  await ts(LONG_TEAMSPACE, 'open');

  const page = async (parent: { kind: 'teamspace' | 'private' | 'page'; id: string }, title: string, icon?: string) =>
    (await apiIn<{ page: Page }>(owner, 'POST', '/api/pages', { parent, title, ...(icon ? { icon } : {}) })).page.id;
  const me = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const priv = { kind: 'private' as const, id: me };

  const tree = await page({ kind: 'teamspace', id: genel }, TITLES.tree);
  const child = await page({ kind: 'page', id: tree }, TITLES.child);
  await page({ kind: 'page', id: tree }, 'İkinci alt');
  const plan = await page({ kind: 'teamspace', id: genel }, TITLES.plan, '📋');
  const long = await page({ kind: 'teamspace', id: genel }, TITLES.long);
  await page({ kind: 'teamspace', id: closed }, 'Kapalı Not');
  const privatePage = await page(priv, TITLES.privatePage, '🔒');
  const shared = await page(priv, TITLES.shared, '🤝');
  // Page bodies (Plan 3): written through the page's room (PUT /api/pages/:id/content), from e2e/fixtures.
  const body = (name: string) => readFileSync(join(__dirname, '..', 'fixtures', `${name}.md`), 'utf8');
  const write = (id: string, markdown: string) => apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
  const editor = await page({ kind: 'teamspace', id: genel }, TITLES.editor, '📝');
  await write(editor, body('page-editor'));
  const locked = await page({ kind: 'teamspace', id: genel }, TITLES.locked);
  await write(locked, body('page-locked'));
  await apiIn(owner, 'PATCH', `/api/pages/${locked}`, { locked: true });
  await write(shared, body('page-editor'));
  // Every block type, prop, style and inline type (the converters' fixture, Plan 3 Task 6); its
  // page link points at Ekip Planı, the other page references stay out of reach on purpose. The
  // fixture's brown text on an orange background (light, 4.49:1) and its red table text on a
  // yellow cell (dark, 3.59:1) are cross-family pairs below AA (see the Task 6 report); here
  // each keeps its text colour on that colour's own background.
  const allBlocks = await page({ kind: 'teamspace', id: genel }, TITLES.allBlocks, '🧱');
  await write(
    allBlocks,
    blocksToMarkdown(ALL_BLOCKS)
      .replace('<page-link id="p-2">', `<page-link id="${plan}">`)
      .replace('{color="brown"} {color="orange_background"}', '{color="brown"} {color="brown_background"}')
      .replace('<td colspan="2" bg="yellow">', '<td colspan="2" bg="red">'),
  );
  for (const title of ['Eski Taslak', 'Silinen Toplantı Notları']) {
    await apiIn(owner, 'DELETE', `/api/pages/${await page({ kind: 'teamspace', id: genel }, title)}`);
  }
  await apiIn(owner, 'PUT', `/api/favorites/${plan}`, {});
  await apiIn(owner, 'PUT', `/api/favorites/${privatePage}`, {});

  // The member joins; the shared page is theirs to read (comment level); the guest joins through its share invite.
  const memberInvite = await apiIn<{ url: string }>(owner, 'POST', '/auth/invite', { email: MEMBER.email, role: 'member' });
  const memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const member = await memberCtx.newPage();
  await member.goto('/login');
  await joinViaUi(member, memberInvite.url, MEMBER);
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${shared}/share`, { principal: `u:${memberId}`, level: 'comment' });
  const guestInvite = await apiIn<{ url: string }>(owner, 'PUT', `/api/pages/${shared}/share`, { principal: GUEST.email, level: 'view' });
  const guestCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const guest = await guestCtx.newPage();
  await guest.goto('/login');
  await joinViaUi(guest, guestInvite.url, GUEST);
  // A pending workspace invite for Bekleyen davetler; an access token for Bağlantılar.
  await apiIn(owner, 'POST', '/auth/invite', { email: 'bekleyen@ernation.test', role: 'member' });
  await apiIn(owner, 'POST', '/api/tokens', { label: 'Sweep ajanı' });
  // A sign-up request waiting for approval (Katılma istekleri); the key and salt are random, nobody signs in as them.
  const strangerCtx = await browser.newContext({ locale: 'tr-TR' });
  const signup = await strangerCtx.request.post('/auth/signup', {
    data: { email: 'istek@ernation.test', name: 'İstek Kişi', key: b64url(crypto.getRandomValues(new Uint8Array(32))), salt: b64url(crypto.getRandomValues(new Uint8Array(16))) },
  });
  expect(signup.status()).toBe(200);
  await strangerCtx.close();

  // An AI app connected through the consent page (as in mcp.spec.ts), for Bağlı uygulamalar.
  const reg = await owner.request.post('/register', {
    data: { client_name: 'Sweep Ajanı', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
  });
  expect(reg.status()).toBe(201);
  const { client_id: clientId } = (await reg.json()) as { client_id: string };
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(b64url(crypto.getRandomValues(new Uint8Array(32)))))));
  await owner.goto(`/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'seed' })}`);
  await Promise.all([owner.waitForRequest((r) => r.url().startsWith(REDIRECT)), owner.getByRole('button', { name: 'İzin ver · Allow' }).click()]);

  // Recents (kept per browser): the owner opens a few pages; İş Ağacı stays expanded.
  for (const id of [long, shared, tree]) {
    await owner.goto(`/p/${id}`);
    await expect(owner.getByTestId('page-title')).toBeVisible();
  }
  const treeRow = row(owner, 'İş Ağacı 🧪').locator('> .row');
  await treeRow.hover();
  await treeRow.getByRole('button', { name: 'Aç', exact: true }).click();
  await expect(row(owner, 'Birinci alt')).toBeVisible();
  await owner.goto('/');
  await expect(sidebar(owner)).toBeVisible();
  await member.goto(`/p/${shared}`);
  await expect(member.getByTestId('page-title')).toHaveText('Paylaşılan Not');
  await guest.goto(`/p/${shared}`);
  await expect(guest.getByTestId('page-title')).toHaveText('Paylaşılan Not');

  await ctx.storageState({ path: stateFile('owner') });
  await memberCtx.storageState({ path: stateFile('member') });
  await guestCtx.storageState({ path: stateFile('guest') });
  // The editor menus' page (Plan 3 Task 7): each menu screen types into a fresh child of it.
  const menus = await page({ kind: 'teamspace', id: genel }, TITLES.menus, '🧭');
  await write(menus, MENUS_BODY);
  // The media page (Plan 3 Task 9): an image, a video, an audio, a file, a PDF and a bookmark
  // uploaded to it, a Lucide page icon and an uploaded cover. The bookmark's image and icon are
  // invented example.test addresses the screens answer themselves.
  const media = await page({ kind: 'teamspace', id: genel }, TITLES.media, 'icon:image:blue');
  const file = (name: string, mime: string, bytes: Buffer) => uploadIn(owner, media, name, mime, bytes);
  const image = await file('göl.png', 'image/png', pngBytes(480, 300, [64, 128, 192]));
  const video = await file('tanıtım.mp4', 'video/mp4', Buffer.from('not a real video'));
  const audio = await file('kayıt.wav', 'audio/wav', wavBytes());
  const sheet = await file('bütçe.csv', 'text/csv', Buffer.from('Kalem;Tutar\nKira;1200\n'));
  const pdf = await file('rapor.pdf', 'application/pdf', pdfBytes());
  const cover = await file('kapak.png', 'image/png', pngBytes(1500, 300, [120, 170, 140]));
  await write(
    media,
    [
      'Ekip gezisinin fotoğrafları ve belgeleri.',
      `<image src="${image}" name="göl.png" caption="Göl kıyısında öğle arası" alt="Mavi bir göl" width="360"/>`,
      `<video src="${video}" name="tanıtım.mp4"/>`,
      `<audio src="${audio}" name="kayıt.wav" caption="Toplantı kaydı"/>`,
      `<file src="${sheet}" name="bütçe.csv"/>`,
      `<pdf src="${pdf}" name="rapor.pdf"/>`,
      '<bookmark url="https://example.test/gezi-rehberi" title="Gezi rehberi" description="Göl çevresinde yürüyüş yolları ve kamp alanları." image="https://example.test/rehber.png" icon="https://example.test/favicon.png"/>',
    ].join('\n\n'),
  );
  await apiIn(owner, 'PATCH', `/api/pages/${media}`, { cover: `file:${cover.slice('/api/files/'.length)}` });
  // Version history (Plan 3 Task 10): a page with two saved versions (the room saves one 3 s
  // after the last edit on the sweep's timings) and one never edited, whose history is empty.
  const history = await page({ kind: 'teamspace', id: genel }, TITLES.history, '🕘');
  const versions = () => apiIn<{ versions: unknown[] }>(owner, 'GET', `/api/pages/${history}/history`).then((r) => r.versions.length);
  await write(history, ['# Haftalık rapor', 'Birinci sürüm: taslak.', 'Silinecek satır.'].join('\n\n'));
  await expect.poll(versions, { timeout: 20_000 }).toBe(1);
  await write(history, ['# Haftalık rapor', 'İkinci sürüm: gözden geçirildi.', 'Yeni eklenen satır.'].join('\n\n'));
  await expect.poll(versions, { timeout: 20_000 }).toBe(2);
  const historyEmpty = await page({ kind: 'teamspace', id: genel }, TITLES.historyEmpty);
  // A page in the trash with its sub-page (Plan 6 Task 13): the trash banner, and the sub-page's "parent is in the trash".
  const trashedPage = await page({ kind: 'teamspace', id: genel }, TITLES.trashedPage);
  await write(trashedPage, 'Bu not çöp kutusuna taşındı.');
  const trashedChild = await page({ kind: 'page', id: trashedPage }, TITLES.trashedChild);
  await write(trashedChild, 'Üst sayfasıyla birlikte çöp kutusunda.');
  await apiIn(owner, 'DELETE', `/api/pages/${trashedPage}`);
  // The button block (Plan 6 Task 11): a page with the button "Toplantı notu" whose template holds a heading, a
  // to-do and an image of this page; the guest may view it (its button shows disabled).
  const buttonPage = await page({ kind: 'teamspace', id: genel }, TITLES.buttonPage, '📝');
  const templateImage = await uploadIn(owner, buttonPage, 'plan.png', 'image/png', pngBytes(240, 150, [150, 120, 180]));
  await write(
    buttonPage,
    [
      'Yeni toplantı notu eklemek için düğmeye tıklayın.',
      [
        '```ernation-button name="Toplantı notu" icon="📝" position="below"',
        '## Gündem',
        '- [ ] Karar',
        `<image src="${templateImage}" name="plan.png" caption="Toplantı planı"/>`,
        '```',
      ].join('\n'),
    ].join('\n\n'),
  );
  await apiIn(owner, 'PUT', `/api/pages/${buttonPage}/share`, { principal: GUEST.email, level: 'view' });
  // Backlinks (Plan 6 Task 6): "Bağlantı Kaynağı" mentions "Bağlı Not" (shown expanded); both under
  // Ekip Planı with no subpage block. The room's D1 copy writes the link within a second here.
  const under = async (title: string) =>
    (await apiIn<{ page: Page }>(owner, 'POST', '/api/pages', { parent: { kind: 'page', id: plan }, title, subpage_block: false })).page.id;
  const backlinkTarget = await under(TITLES.backlinkTarget);
  const backlinkSource = await under(TITLES.backlinkSource);
  await write(backlinkSource, `Toplantı kararları için <mention-page id="${backlinkTarget}">${TITLES.backlinkTarget}</mention-page> sayfasına bakın.`);
  await apiIn(owner, 'PATCH', `/api/pages/${backlinkTarget}`, { backlinks: 'expanded' });
  const linked = (id: string) => apiIn<{ pages: unknown[] }>(owner, 'GET', `/api/pages/${id}/backlinks`).then((r) => r.pages.length);
  await expect.poll(() => linked(backlinkTarget), { timeout: 20_000 }).toBe(1);
  await expect.poll(() => linked(plan), { timeout: 20_000 }).toBe(1);
  // Comments (Plan 6 Task 4): under "Yorumlu sayfa", one "Yorumlu sayfa" and one "Çözülecek
  // yorumlar" per matrix cell. The cells run in parallel and every comment screen puts a caret, a
  // selection or a new thread in its page, which the other cells would see as another person's
  // cursor (a name label at the caret, a highlight over the text) or as text and threads of their
  // own: each cell comments on its own pages. Each "Yorumlu sayfa" has an inline thread made in the
  // editor (the owner's comment on "toplantı", the member's reply and their 👍 on it) and an image
  // with a block thread; the guest may view them all (the viewer's screen: shared once, at the top).
  const commentsRoot = await page({ kind: 'teamspace', id: genel }, TITLES.commentsRoot, '💬');
  const commentBody = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }];
  const commentsPages: Record<string, string> = {};
  const commentsScratches: Record<string, string> = {};
  for (const cell of CELLS) {
    const commentsPage = await page({ kind: 'page', id: commentsRoot }, COMMENT_TITLES.page, '💬');
    const commentImage = await uploadIn(owner, commentsPage, 'pano.png', 'image/png', pngBytes(320, 180, [180, 140, 90]));
    await write(commentsPage, ['Yorumlu toplantı notları burada duruyor.', `<image src="${commentImage}" name="pano.png" caption="Proje panosu" width="320"/>`, 'Son satır.'].join('\n\n'));
    await owner.goto(`/p/${commentsPage}`);
    await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
    const firstLine = owner.getByTestId('editor-body').locator('.bn-inline-content', { hasText: 'Yorumlu toplantı' }).first();
    await firstLine.click();
    await firstLine.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent!.indexOf('toplantı');
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + 'toplantı'.length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(r);
        return;
      }
    });
    await owner.locator('.ern-toolbar').getByRole('button', { name: 'Yorum', exact: true }).click();
    await owner.getByTestId('comment-composer').locator('[contenteditable="true"]').click();
    await owner.keyboard.type('Toplantı tarihini netleştirelim.');
    await owner.keyboard.press('Enter');
    const mark = owner.getByTestId('editor-body').locator('.bn-thread-mark', { hasText: 'toplantı' }).first();
    await expect(mark).toBeVisible({ timeout: 10_000 });
    const inlineThread = (await mark.getAttribute('data-bn-thread-id'))!;
    const threads = `/api/pages/${commentsPage}/threads`;
    await apiIn(member, 'POST', `${threads}/${inlineThread}/comments`, { comment: { body: commentBody('Perşembe uygun mu?') } });
    const opened = await apiIn<{ thread: { comments: { id: string }[] } }>(owner, 'GET', `${threads}/${inlineThread}`);
    await apiIn(member, 'POST', `${threads}/${inlineThread}/comments/${opened.thread.comments[0]!.id}/reactions`, { emoji: '👍' });
    const commentBlocks = JSON.parse((await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${commentsPage}/content?format=json`)).content) as { id: string; type: string }[];
    const imageBlock = commentBlocks.find((b) => b.type === 'image')!.id;
    await apiIn(owner, 'POST', threads, { initialComment: { body: commentBody('Bu görsel kapakta kullanılsın.') }, metadata: { anchor: 'block', block: imageBlock } });
    const commentsScratch = await page({ kind: 'page', id: commentsRoot }, COMMENT_TITLES.scratch);
    await write(commentsScratch, 'Çözülecek cümle burada duruyor.');
    commentsPages[cell.id] = commentsPage;
    commentsScratches[cell.id] = commentsScratch;
  }
  await owner.goto('/');
  await apiIn(owner, 'PUT', `/api/pages/${commentsRoot}/share`, { principal: GUEST.email, level: 'view' });
  // Search (Plan 6 Task 2): a teamspace page and a private one whose bodies hold "bütçe kararı"; the
  // screens wait until the room has written both bodies back to the search index.
  const meetingNotes = await page({ kind: 'teamspace', id: genel }, TITLES.meetingNotes, '🗒️');
  await write(meetingNotes, 'Bu toplantıda bütçe kararı alındı.');
  const secretPlan = await page(priv, TITLES.secretPlan);
  await write(secretPlan, 'Bütçe kararı gizli ayrıntı içeriyor.');
  const found = () => apiIn<{ results: { id: string }[] }>(owner, 'POST', '/api/search', { q: 'butce karari' }).then((r) => r.results.map((x) => x.id));
  await expect.poll(found, { timeout: 20_000 }).toEqual(expect.arrayContaining([meetingNotes, secretPlan]));
  // Plan 6 Task 5: the cells' comment pages show bubbles at every size ("Yalnız simge"), so their
  // screens keep the floating thread and the block badge; the comments panel, the discussion and the
  // margin get pages of their own, and a database row has a thread on its Durum.
  for (const id of [...Object.values(commentsPages), ...Object.values(commentsScratches)]) await apiIn(owner, 'PATCH', `/api/pages/${id}`, { comments_inline: 'minimal' });
  /** A text comment on `word` of the line showing `line`, made in the editor; its thread id. */
  const commentInEditor = async (pageId: string, line: string, word: string, text: string) => {
    await owner.goto(`/p/${pageId}`);
    await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
    const content = owner.getByTestId('editor-body').locator('.bn-inline-content', { hasText: line }).first();
    await content.click();
    await content.evaluate((el, w) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent!.indexOf(w);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + w.length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(r);
        return;
      }
    }, word);
    await owner.locator('.ern-toolbar').getByRole('button', { name: 'Yorum', exact: true }).click();
    await owner.getByTestId('comment-composer').locator('[contenteditable="true"]').click();
    await owner.keyboard.type(text);
    await owner.keyboard.press('Enter');
    const marked = owner.getByTestId('editor-body').locator('.bn-thread-mark', { hasText: word }).first();
    await expect(marked).toBeVisible({ timeout: 10_000 });
    return (await marked.getAttribute('data-bn-thread-id'))!;
  };
  const commentsPanel = await page({ kind: 'teamspace', id: genel }, TITLES.commentsPanel, '🗨️');
  await write(commentsPanel, ['Yorum paneli toplantı özeti burada.', 'Karar satırı da yorumlu.', 'Son satır çözüldü.'].join('\n\n'));
  await commentInEditor(commentsPanel, 'Yorum paneli', 'toplantı', 'Özet perşembeye kadar bitsin.');
  const decision = await commentInEditor(commentsPanel, 'Karar satırı', 'Karar', 'Bu kararı ekiple paylaşalım.');
  const settled = await commentInEditor(commentsPanel, 'Son satır', 'çözüldü', 'Bu konu kapandı.');
  const panelThreads = `/api/pages/${commentsPanel}/threads`;
  await apiIn(member, 'POST', `${panelThreads}/${decision}/comments`, { comment: { body: commentBody('Paylaştım, teşekkürler.') } });
  await apiIn(owner, 'POST', `${panelThreads}/${settled}/resolve`);
  const discussion = await apiIn<{ id: string }>(owner, 'POST', panelThreads, { initialComment: { body: commentBody('Bu sayfa haftalık toplantının özeti.') }, metadata: { anchor: 'page' } });
  await apiIn(member, 'POST', `${panelThreads}/${discussion.id}/comments`, { comment: { body: commentBody('Gelecek hafta ben yazarım.') } });
  const commentsOrphan = await page({ kind: 'teamspace', id: genel }, TITLES.commentsOrphan);
  await write(commentsOrphan, 'Bu cümle birazdan değişecek.');
  await commentInEditor(commentsOrphan, 'Bu cümle', 'birazdan', 'Bu ifadeyi netleştirelim.');
  await write(commentsOrphan, 'Metin bir ajan tarafından yeniden yazıldı.');
  const commentsDbMade = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'teamspace', id: genel },
    title: TITLES.commentsDb,
    properties: [
      { name: 'Durum', type: 'select', config: { options: [{ id: 'srm', name: 'Sürüyor', color: 'blue' }] } },
      { name: 'Not', type: 'rich_text' },
    ],
  });
  const commentsDb = commentsDbMade.page.id;
  const commentsDurum = commentsDbMade.database.schema.properties.find((p) => p.name === 'Durum')!.id;
  const commentsRow = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${commentsDb}/rows`, { rows: [{ title: TITLES.commentsRow, values: { [commentsDurum]: 'srm' } }] })).rows[0]!.id;
  const rowThreads = `/api/pages/${commentsRow}/threads`;
  await apiIn(owner, 'POST', rowThreads, { initialComment: { body: commentBody('Durum hâlâ doğru mu?') }, metadata: { anchor: 'property', property: commentsDurum } });
  await apiIn(member, 'POST', rowThreads, { initialComment: { body: commentBody('Bu görevi cuma bitirelim.') }, metadata: { anchor: 'page' } });
  const dbs = await seedDatabases(owner, genel, priv, memberId);
  const inline = await seedInline(owner, genel, closed, dbs.tasks);
  // The Inbox (Plan 6 Task 7): what the seed's shares and assignments sent the member goes to the
  // archive (inbox-archive); then the member gets exactly a mention, a reply, an assignment and a
  // share (inbox-items, newest first: share, assignment, reply, mention). The owner's Inbox ends
  // empty (inbox-empty). Every step leaves pages, rows and shares as they were.
  await apiIn(member, 'POST', '/api/inbox/archive', { scope: 'all', archived: true });
  const words = (t: string) => ({ type: 'text', text: t, styles: {} });
  const thread = (who: import('@playwright/test').Page, content: unknown[]) =>
    apiIn<{ id: string }>(who, 'POST', `/api/pages/${plan}/threads`, { initialComment: { body: [{ type: 'paragraph', content }] }, metadata: { anchor: 'page' } }).then((r) => r.id);
  await thread(owner, [words('Sprint planını gözden geçirir misin '), { type: 'mention', props: { kind: 'user', id: memberId, label: MEMBER.name, date: '' } }, words('?')]);
  const asked = await thread(member, [words('Haftalık toplantı perşembe mi?')]);
  await apiIn(owner, 'POST', `/api/pages/${plan}/threads/${asked}/comments`, { comment: { body: [{ type: 'paragraph', content: [words('Evet, perşembe 14.00’te.')] }] } });
  const sorumlu = dbs.taskProps.Sorumlu!;
  await apiIn(owner, 'PATCH', `/api/pages/${dbs.taskRow}/properties`, { values: { [sorumlu]: [] } });
  await apiIn(owner, 'PATCH', `/api/pages/${dbs.taskRow}/properties`, { values: { [sorumlu]: [memberId] } });
  await apiIn(owner, 'DELETE', `/api/pages/${shared}/share/u:${memberId}`);
  await apiIn(owner, 'PUT', `/api/pages/${shared}/share`, { principal: `u:${memberId}`, level: 'comment' });
  await expect.poll(() => apiIn<{ unread: number }>(member, 'GET', '/api/inbox/count').then((r) => r.unread)).toBe(4);
  await apiIn(owner, 'POST', '/api/inbox/archive', { scope: 'all', archived: true });
  const seed: Seed = {
    clientId, redirect: REDIRECT, genel, closed, tree, child, plan, long, privatePage, shared, editor, locked, allBlocks, menus, media, history, historyEmpty, trashedPage, trashedChild, buttonPage, commentsRoot, commentsPages, commentsScratches,
    backlinkTarget, backlinkSource, meetingNotes, secretPlan, commentsPanel, commentsOrphan, commentsDb, commentsRow, commentsDurum, ...dbs, ...inline,
  };
  writeFileSync(SEED_FILE, JSON.stringify(seed, null, 2));
  await Promise.all([ctx.close(), memberCtx.close(), guestCtx.close()]);
});
