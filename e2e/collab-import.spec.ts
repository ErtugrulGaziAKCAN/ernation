import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, OWNER, section, sidebar, signInViaUi } from './helpers';

// Plan 6 Task 10: import. The sidebar's "İçe aktar" turns two Markdown files into two private
// pages, and a CSV into a new database (every column text) in a teamspace picked under "Nereye?";
// a database's "⋯ › CSV ile birleştir" adds a CSV's rows after the column mapping, never changing
// the rows already there, and lists the column it could not match.

const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;
let ts = '';
let tsName = '';
const tag = Date.now().toString(36);

type Row = { id: string; title: string; values: Record<string, unknown> };
type Schema = { properties: { id: string; name: string; type: string; config: { options?: { id: string; name: string }[] } }[] };

const dialog = (page: Page) => page.getByTestId('import-dialog');
const rowsOf = async (db: string) => (await apiIn<{ rows: Row[] }>(owner, 'POST', `/api/databases/${db}/query`, { page_size: 100 })).rows;
const markdownOf = async (id: string) => (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content?format=markdown`)).content;
const treePages = async () => (await apiIn<{ pages: { id: string; title: string; kind: string; parent_id: string | null; parent_kind: string }[] }>(owner, 'GET', '/api/tree')).pages;

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  tsName = `İçe Aktarım ${tag}`;
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: tsName, access: 'open' })).teamspace.id;
  await owner.reload();
  await expect(sidebar(owner)).toBeVisible();
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('import two .md files into Özel: two pages with their headings and lists', async () => {
  await sidebar(owner).getByRole('button', { name: 'İçe aktar' }).click();
  await expect(dialog(owner)).toBeVisible();
  await expect(dialog(owner).getByRole('tab', { name: 'Metin ve Markdown' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog(owner).getByTestId('import-target')).toHaveText('Özel');
  const one = `Toplantı ${tag}`;
  const two = `Plan ${tag}`;
  await dialog(owner).getByTestId('import-file').setInputFiles([
    { name: `${one}.md`, mimeType: 'text/markdown', buffer: Buffer.from('# Gündem\n\n- bütçe\n- takvim\n\nSon **not**.\n') },
    { name: `${two}.markdown`, mimeType: 'text/markdown', buffer: Buffer.from('## Adımlar\n\n1. Taslak\n2. Gözden geçir\n') },
  ]);
  await expect(dialog(owner).getByTestId('import-summary')).toContainText('2 sayfa içe aktarıldı', { timeout: 15_000 });
  await dialog(owner).getByRole('button', { name: 'Kapat' }).click();
  await expect(dialog(owner)).toHaveCount(0);

  const pages = await treePages();
  const first = pages.find((p) => p.title === one)!;
  const second = pages.find((p) => p.title === two)!;
  expect(first.parent_kind).toBe('private');
  expect(second.parent_kind).toBe('private');
  await expect(section(owner, 'private').locator(`[data-testid="page-row"][data-title="${one}"]`)).toBeVisible({ timeout: 10_000 });
  await expect(section(owner, 'private').locator(`[data-testid="page-row"][data-title="${two}"]`)).toBeVisible();
  const md1 = await markdownOf(first.id);
  for (const line of ['# Gündem', '- bütçe', '- takvim', 'Son **not**.']) expect(md1).toContain(line);
  const md2 = await markdownOf(second.id);
  for (const line of ['## Adımlar', '1. Taslak', '2. Gözden geçir']) expect(md2).toContain(line);
  // The page shows them as blocks.
  await owner.goto(`/p/${first.id}`);
  const body = owner.getByTestId('editor-body');
  await expect(body.locator('[data-content-type="heading"]')).toHaveText('Gündem');
  await expect(body.locator('[data-content-type="bulletListItem"]')).toHaveCount(2);
});

test('import a CSV as a new database: 3 rows, text columns', async () => {
  await sidebar(owner).getByRole('button', { name: 'İçe aktar' }).click();
  await dialog(owner).getByRole('tab', { name: 'CSV' }).click();
  // "Nereye?": the teamspace.
  await dialog(owner).getByTestId('import-target').click();
  const picker = owner.getByRole('dialog', { name: 'Nereye?' });
  await picker.getByRole('combobox').fill(tsName);
  await picker.getByRole('option', { name: tsName }).click();
  await expect(dialog(owner).getByTestId('import-target')).toHaveText(tsName);
  const title = `Tedarikçiler ${tag}`;
  const csv = '﻿Firma;Şehir;Telefon\r\nAkın Ltd;İzmir;0232 000 00 00\r\nBora AŞ;Ankara;"0312 ""dahili"" 5"\r\nCan Ticaret;;0212 000 00 00\r\n';
  await dialog(owner).getByTestId('import-file').setInputFiles({ name: `${title}.csv`, mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await expect(dialog(owner).getByTestId('import-summary')).toContainText('3 satır eklendi', { timeout: 15_000 });
  await dialog(owner).getByRole('button', { name: 'Kapat' }).click();

  const db = (await treePages()).find((p) => p.title === title)!;
  expect(db.kind).toBe('database');
  expect(db.parent_id).toBe(ts);
  const info = await apiIn<{ database: { schema: Schema } }>(owner, 'GET', `/api/databases/${db.id}`);
  expect(info.database.schema.properties.map((p) => [p.name, p.type])).toEqual([
    ['Firma', 'title'],
    ['Şehir', 'rich_text'],
    ['Telefon', 'rich_text'],
  ]);
  const [, sehir, telefon] = info.database.schema.properties;
  const rows = await rowsOf(db.id);
  expect(rows.map((r) => r.title)).toEqual(['Akın Ltd', 'Bora AŞ', 'Can Ticaret']);
  expect(rows[0]!.values[sehir!.id]).toEqual([{ type: 'text', text: 'İzmir', styles: {} }]);
  expect(rows[1]!.values[telefon!.id]).toEqual([{ type: 'text', text: '0312 "dahili" 5', styles: {} }]);
  expect(rows[2]!.values[sehir!.id] ?? null).toBeNull();
  await owner.goto(`/p/${db.id}`);
  await expect(owner.getByTestId('database-view')).toContainText('Bora AŞ');
});

test('merge a CSV into Görevler: 2 new rows, existing rows unchanged, an unmatched column listed', async () => {
  const created = await apiIn<{ page: { id: string }; database: { schema: Schema } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'teamspace', id: ts },
    title: 'Görevler',
    properties: [
      { name: 'Durum', type: 'status' },
      { name: 'Not', type: 'rich_text' },
    ],
  });
  const db = created.page.id;
  const [, durum, not] = created.database.schema.properties;
  await apiIn(owner, 'POST', `/api/databases/${db}/rows`, {
    rows: [
      { title: 'Var olan 1', values: { [not!.id]: [{ type: 'text', text: 'eski', styles: {} }] } },
      { title: 'Var olan 2' },
    ],
  });
  const before = await rowsOf(db);
  await owner.goto(`/p/${db}`);
  await expect(owner.getByTestId('database-view')).toContainText('Var olan 2');
  await owner.getByTestId('db-view-settings').click();
  await owner.getByRole('menuitem', { name: 'CSV ile birleştir' }).click();
  await expect(dialog(owner)).toBeVisible();
  await dialog(owner).getByTestId('import-file').setInputFiles({
    name: 'ekler.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('ad,durum,Fazla sütun,not\nYeni 1,Sürüyor,x,ilk not\nYeni 2,,y,\n'),
  });
  const mapping = dialog(owner).getByTestId('csv-mapping');
  await expect(mapping).toBeVisible();
  // Matched by name, case and Turkish letters folded; the unmatched column is listed and skipped.
  await expect(mapping.getByTestId('csv-mapping-select')).toHaveCount(4);
  await expect(mapping.getByTestId('csv-mapping-select').nth(0)).toHaveValue('title');
  await expect(mapping.getByTestId('csv-mapping-select').nth(1)).toHaveValue(durum!.id);
  await expect(mapping.getByTestId('csv-mapping-select').nth(2)).toHaveValue('');
  await expect(mapping.getByTestId('csv-unmatched')).toContainText('Fazla sütun');
  await expect(mapping).toContainText('Var olan satırlar değişmez; yalnız yeni satırlar eklenir.');
  await dialog(owner).getByTestId('import-start').click();
  await expect(dialog(owner).getByTestId('import-summary')).toContainText('2 satır eklendi', { timeout: 15_000 });
  await dialog(owner).getByRole('button', { name: 'Kapat' }).click();

  const after = await rowsOf(db);
  expect(after).toHaveLength(4);
  for (const old of before) expect(after.find((r) => r.id === old.id)).toEqual(old);
  const fresh = after.filter((r) => !before.some((b) => b.id === r.id));
  expect(fresh.map((r) => r.title)).toEqual(['Yeni 1', 'Yeni 2']);
  const sOpts = created.database.schema.properties[1]!.config.options!;
  expect(fresh[0]!.values[durum!.id]).toBe(sOpts.find((o) => o.name === 'Sürüyor')!.id);
  expect(fresh[0]!.values[not!.id]).toEqual([{ type: 'text', text: 'ilk not', styles: {} }]);
  await expect(owner.getByTestId('database-view')).toContainText('Yeni 2', { timeout: 10_000 });
});
