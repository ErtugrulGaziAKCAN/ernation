import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, hoverClick, OWNER, pageIdOf, row, signInViaUi, uploadIn } from './helpers';

// Plan 4 Task 9 (P4-R7, P4-R17, P4-R37): "Çoğalt" copies a page right after itself, with its
// body, sub-pages and files. From the sidebar's row menu and ⌘D on a focused sidebar row the copy
// is made where it is and nothing opens; from the page's "⋯" menu the copy opens. In the editor,
// "Çoğalt" (the block menu's item and ⌘D run the same duplicateBlock) on a subpage block copies its
// page and points a new block at the copy.

const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;
let ts = '';

const bodyOf = (page: Page) => page.getByTestId('editor-body');
const editorOf = (page: Page) => page.getByTestId('page-editor');
// A 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function newPage(title: string, parent?: string): Promise<string> {
  const p = parent ? { kind: 'page', id: parent } : { kind: 'teamspace', id: ts };
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: p, title })).page.id;
}

async function open(id: string) {
  await owner.goto(`/p/${id}`);
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

const rows = (title: string) => row(owner, title);

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Çoğaltma Ekibi', access: 'open' })).teamspace.id;
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('"Çoğalt" in the sidebar row menu copies a page with an image and opens nothing; ⌘D on the focused sidebar row does the same; "⋯ › Çoğalt" opens the copy; the copy\'s image loads', async () => {
  const pic = await newPage('Resimli sayfa');
  const url = await uploadIn(owner, pic, 'nokta.png', 'image/png', PNG);
  await apiIn(owner, 'PUT', `/api/pages/${pic}/content`, { mode: 'replace', blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'Resmin üstü', styles: {} }] }, { type: 'image', props: { url, name: 'nokta.png' } }] });
  const other = await newPage('Başka sayfa');
  await open(other);
  await expect(rows('Resimli sayfa')).toHaveCount(1);

  // The sidebar row menu: the copy appears next to it, the open page stays.
  await hoverClick(rows('Resimli sayfa').first().locator('> .row'), 'Sil, kopyala, yeniden adlandır ve daha fazlası');
  await owner.getByRole('menuitem', { name: 'Çoğalt' }).click();
  await expect(rows('Resimli sayfa')).toHaveCount(2);
  expect(pageIdOf(owner)).toBe(other);

  // ⌘D (Ctrl+D) on a focused sidebar row: no browser bookmark dialog, one more copy.
  await rows('Resimli sayfa').first().locator('> .row').focus();
  await owner.keyboard.press('ControlOrMeta+d');
  await expect(rows('Resimli sayfa')).toHaveCount(3);
  expect(pageIdOf(owner)).toBe(other);

  // The page's "⋯" menu: the copy opens.
  await open(pic);
  await owner.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await owner.getByRole('menuitem', { name: 'Çoğalt' }).click();
  await expect.poll(() => pageIdOf(owner)).not.toBe(pic);
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(rows('Resimli sayfa')).toHaveCount(4);
  const img = bodyOf(owner).locator('img').first();
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  // Its address is the copy's own file.
  expect(await img.getAttribute('src')).toContain(`/api/files/${pageIdOf(owner)}/`);
});

test('duplicating a subpage block creates a page copy', async () => {
  const parent = await newPage('Ana sayfa');
  // The child's subpage block is appended to the parent's body by the server.
  await newPage('Çocuk sayfa', parent);
  await open(parent);
  const subs = bodyOf(owner).locator('.bn-block-content[data-content-type="subpage"]');
  await expect(subs).toHaveCount(1);
  // The block menu's "Çoğalt" on the subpage block.
  await subs.first().hover();
  const handle = owner.locator('.bn-side-menu .ern-side-handle');
  await expect(handle).toBeVisible();
  await handle.click();
  const menu = owner.getByRole('dialog', { name: 'Blok menüsü' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Çoğalt' }).click();
  await expect(subs).toHaveCount(2);
  const ids = await subs.evaluateAll((els) => els.map((el) => el.getAttribute('data-page-id')));
  expect(new Set(ids).size).toBe(2);
  // The sidebar shows both pages under the parent (opened), with the same title.
  const parentRow = rows('Ana sayfa').first();
  await parentRow.locator('> .row').focus();
  await owner.keyboard.press('ArrowRight');
  await expect(parentRow.locator('[data-testid="page-row"][data-title="Çocuk sayfa"]')).toHaveCount(2);
  expect(await parentRow.locator('[data-testid="page-row"][data-title="Çocuk sayfa"]').evaluateAll((els) => els.map((el) => el.getAttribute('data-page-id')).sort())).toEqual([...ids].sort());
});

test('⌘D on a selected subpage block copies its page (P4-R73 M7)', async () => {
  const parent = await newPage('Kısayol sayfası');
  const kid = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'page', id: parent }, title: 'Kısayol çocuğu', subpage_block: false })).page.id;
  await apiIn(owner, 'PUT', `/api/pages/${parent}/content`, {
    mode: 'replace',
    blocks: [{ type: 'paragraph', content: [{ type: 'text', text: 'Üstteki satır', styles: {} }] }, { type: 'subpage', props: { pageId: kid, label: 'Kısayol çocuğu' } }],
  });
  await open(parent);
  const subs = bodyOf(owner).locator('.bn-block-content[data-content-type="subpage"]');
  await expect(subs).toHaveCount(1);
  // The caret in the line above, Esc selects that block, ↓ selects the subpage block, ⌘D.
  await bodyOf(owner).getByText('Üstteki satır').click();
  await owner.keyboard.press('End');
  await owner.keyboard.press('Escape');
  await owner.keyboard.press('ArrowDown');
  await expect(bodyOf(owner).locator('.ern-block-selected .bn-block-content[data-content-type="subpage"]')).toHaveCount(1);
  await owner.keyboard.press('ControlOrMeta+d');
  await expect(subs).toHaveCount(2);
  const ids = await subs.evaluateAll((els) => els.map((el) => el.getAttribute('data-page-id')));
  expect(ids[0]).toBe(kid);
  expect(ids[1]).not.toBe(kid);
  const copy = await apiIn<{ page: { title: string; parent_id: string } }>(owner, 'GET', `/api/pages/${ids[1]}`);
  expect(copy.page).toMatchObject({ title: 'Kısayol çocuğu', parent_id: parent });
});
