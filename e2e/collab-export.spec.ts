import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Download, type Page } from '@playwright/test';
import { apiIn, createWatch, joinViaUi, MEMBER, OWNER, signInViaUi, uploadIn } from './helpers';

// Plan 6 Task 9: export. "⋯ › Dışa aktar" of a page downloads its Markdown with its sub-pages and
// files in a ZIP; a database's toolbar "⋯ › Dışa aktar" downloads the current view's rows as CSV; a
// reference to a page the exporter cannot see is written as "Erişilemeyen sayfa" (F1); a guest
// with only `view` gets no "Dışa aktar"; reloading while an export runs asks first (F29).

const { watch, errors, unexpected } = createWatch([/^(owner|member|guest) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
let ownerId = '';

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const text = (t: string) => ({ type: 'text', text: t, styles: {} });

async function newPage(page: Page, title: string, parent: { kind: string; id: string } = { kind: 'teamspace', id: ts }): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', { parent, title })).page.id;
}
async function setBlocks(page: Page, id: string, blocks: unknown[]) {
  await apiIn(page, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', blocks });
}
async function blockTypes(page: Page, id: string): Promise<string[]> {
  return (JSON.parse((await apiIn<{ content: string }>(page, 'GET', `/api/pages/${id}/content?format=json`)).content) as { type: string }[]).map((b) => b.type);
}
async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}
/** The page "⋯" menu's "Dışa aktar", if it is there. */
const pageExportItem = (page: Page) => page.getByRole('menuitem', { name: 'Dışa aktar' });
async function openPageExport(page: Page) {
  await page.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await pageExportItem(page).click();
  await expect(page.getByTestId('export-dialog')).toBeVisible();
}
async function startDownload(page: Page): Promise<Download> {
  const download = page.waitForEvent('download');
  await page.getByTestId('export-start').click();
  return download;
}
const bytesOf = async (d: Download) => readFileSync((await d.path())!);

/** The entries of a store-only ZIP. */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let at = 0;
  while (buf.readUInt32LE(at) === 0x04034b50) {
    expect(buf.readUInt16LE(at + 6) & 0x0800).toBe(0x0800);
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extra = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString('utf8');
    const start = at + 30 + nameLen + extra;
    out.set(name, buf.subarray(start, start + size));
    at = start + size;
  }
  return out;
}

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Dışa Aktarma ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
  ownerId = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('"⋯ › Dışa aktar" of a page with a sub-page and an image downloads a ZIP whose .md links to the sub-page file', async () => {
  const main = await newPage(owner, 'Proje notu');
  const url = await uploadIn(owner, main, 'resim.png', 'image/png', PNG);
  await setBlocks(owner, main, [
    { type: 'paragraph', content: [text('Giriş metni')] },
    { type: 'image', props: { url, name: 'resim.png' } },
  ]);
  // A sub-page: its block joins the parent's body after the answer.
  await newPage(owner, 'Alt sayfa', { kind: 'page', id: main });
  await expect.poll(() => blockTypes(owner, main), { timeout: 15_000 }).toContain('subpage');

  await open(owner, main);
  await openPageExport(owner);
  const dialog = owner.getByTestId('export-dialog');
  await expect(dialog.getByLabel('Biçim')).toHaveValue('md');
  await expect(dialog.getByRole('switch', { name: 'Alt sayfaları dahil et' })).toBeChecked();
  await expect(dialog.getByRole('switch', { name: 'Alt sayfalar için klasör oluştur' })).toBeChecked();
  await expect(dialog.getByRole('switch', { name: 'Dosyaları ve görselleri dahil et' })).toBeChecked();
  const download = await startDownload(owner);
  expect(download.suggestedFilename()).toBe('Proje notu.zip');
  const files = unzip(await bytesOf(download));
  expect([...files.keys()].sort()).toEqual(['Proje notu.md', 'Proje notu/Alt sayfa.md', 'Proje notu/resim.png']);
  const md = files.get('Proje notu.md')!.toString('utf8');
  expect(md).toContain('# Proje notu');
  expect(md).toContain('Giriş metni');
  expect(md).toContain('[Alt sayfa](Proje%20notu/Alt%20sayfa.md)');
  expect(md).toContain('src="Proje%20notu/resim.png"');
  expect(files.get('Proje notu/resim.png')!.equals(PNG)).toBe(true);
  await expect(owner.getByText('Dışa aktarma bitti')).toBeVisible();
  await expect(owner.getByTestId('export-dialog')).toHaveCount(0);
});

test('exporting Görevler from its filtered view downloads only those rows as CSV', async () => {
  const host = await newPage(owner, 'Görev sayfası');
  const made = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'page', id: host }, title: 'Görevler', properties: [{ name: 'Puan', type: 'number' }],
  });
  const db = made.page.id;
  const puan = made.database.schema.properties.find((p) => p.name === 'Puan')!.id;
  await apiIn(owner, 'POST', `/api/databases/${db}/rows`, {
    rows: [{ title: 'Düşük', values: { [puan]: 1 } }, { title: 'Orta', values: { [puan]: 5 } }, { title: 'Yüksek', values: { [puan]: 9 } }],
  });
  const views = await apiIn<{ views: { id: string }[] }>(owner, 'PATCH', `/api/databases/${db}/views`, {
    ops: [{ op: 'add', view: { type: 'table', name: 'Önemli', filter: { property: puan, condition: 'greater_than', value: 2 }, sorts: [{ property: puan, direction: 'descending' }] } }],
  });
  const view = views.views.at(-1)!.id;

  await owner.goto(`/p/${db}?v=${view}`);
  await expect(owner.getByTestId('db-toolbar')).toBeVisible({ timeout: 15_000 });
  await owner.getByTestId('db-view-settings').click();
  await owner.getByRole('menuitem', { name: 'Dışa aktar' }).click();
  const dialog = owner.getByTestId('export-dialog');
  await expect(dialog.getByLabel('Veritabanı')).toHaveValue('view');
  await expect(dialog.getByRole('switch', { name: 'Satır içeriklerini dahil et' })).not.toBeChecked();
  const download = await startDownload(owner);
  expect(download.suggestedFilename()).toBe('Görevler.csv');
  const csv = (await bytesOf(download)).toString('utf8');
  expect(csv).toBe('﻿Ad,Puan\r\nYüksek,9\r\nOrta,5\r\n');
});

test('a page mentioning the owner\'s private page exports, for the member, "Erişilemeyen sayfa" without its title', async () => {
  const secret = await newPage(owner, 'Maaş tablosu', { kind: 'private', id: ownerId });
  const shared = await newPage(owner, 'Ekip özeti');
  await setBlocks(owner, shared, [
    { type: 'paragraph', content: [text('Bakınız: '), { type: 'mention', props: { kind: 'page', id: secret, date: '', label: 'Maaş tablosu' } }] },
  ]);
  await open(member, shared);
  await openPageExport(member);
  const download = await startDownload(member);
  expect(download.suggestedFilename()).toBe('Ekip özeti.md');
  const md = (await bytesOf(download)).toString('utf8');
  expect(md).toContain('Bakınız: Erişilemeyen sayfa');
  expect(md).not.toContain('Maaş');
  expect(md).not.toContain(secret);
});

test('a guest with view sees no "Dışa aktar"', async ({ browser }) => {
  const page = await newPage(owner, 'Misafir sayfası');
  const email = `misafir-${Date.now().toString(36)}@ernation.test`;
  // The share menu's guest invite: a link that joins as a guest with `view` on this page.
  const { url } = await apiIn<{ url: string }>(owner, 'PUT', `/api/pages/${page}/share`, { principal: email, level: 'view' });
  const guestCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const guest = await guestCtx.newPage();
  watch(guest, 'guest');
  try {
    await guest.goto('/login');
    await joinViaUi(guest, url, { name: 'Misafir Kişi', password: 'e2e-sifre-misafir-1' });
    await open(guest, page);
    await guest.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
    await expect(guest.getByRole('menu')).toBeVisible();
    await expect(pageExportItem(guest)).toHaveCount(0);
    // With full access the guest may export.
    const guestId = (await apiIn<{ user: { id: string } }>(guest, 'GET', '/auth/me')).user.id;
    await apiIn(owner, 'PUT', `/api/pages/${page}/share`, { principal: `u:${guestId}`, level: 'full' });
    await guest.keyboard.press('Escape');
    await guest.reload();
    await expect(guest.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
    await guest.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
    await expect(pageExportItem(guest)).toBeVisible();
  } finally {
    await guestCtx.close();
  }
});

test('reloading during an export asks first', async () => {
  const id = await newPage(member, 'Uzun dışa aktarma');
  await setBlocks(member, id, [{ type: 'paragraph', content: [text('Bekleyen gövde')] }]);
  await open(member, id);
  // The bodies wait until the test lets them go: the export is running meanwhile.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await member.route('**/api/export/pages', async (route) => {
    await gate;
    await route.continue();
  });
  await openPageExport(member);
  const download = member.waitForEvent('download');
  await member.getByTestId('export-start').click();
  await expect(member.getByTestId('export-progress')).toBeVisible();
  // A person reads the browser's question and stays.
  const asked = new Promise<string>((resolve) => member.once('dialog', (d) => (resolve(d.type()), void d.dismiss())));
  void member.reload().catch(() => {});
  expect(await asked).toBe('beforeunload');
  // Staying keeps the export: it finishes and downloads.
  release();
  expect((await download).suggestedFilename()).toBe('Uzun dışa aktarma.md');
  await member.unroute('**/api/export/pages');
});
