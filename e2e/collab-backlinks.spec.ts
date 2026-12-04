import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, OWNER, signInViaUi } from './helpers';

// Plan 6 Task 6: backlinks. A page mentioned from another page's body shows "1 geri bağlantı" under
// its title (the room's D1 copy writes `page_links`); the popover lists the linking page and opens
// it. "⋯ › Sayfayı özelleştir › Geri bağlantılar: Genişletilmiş" lists them under the title instead.

const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let owner: Page;
let ts = '';
let projeler = '';
let source = '';
const tag = Date.now().toString(36);
const PROJELER = `Projeler ${tag}`;
const SOURCE = `Haftalık plan ${tag}`;

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const menu = (page: Page) => page.getByTestId('suggestion-menu');

async function newPage(title: string): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title })).page.id;
}
async function open(id: string) {
  await owner.goto(`/p/${id}`);
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}
const backlinks = (id: string) => apiIn<{ pages: { id: string }[] }>(owner, 'GET', `/api/pages/${id}/backlinks`).then((r) => r.pages.map((p) => p.id));

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Bağlantı Ekibi ${tag}`, access: 'open' })).teamspace.id;
  projeler = await newPage(PROJELER);
  source = await newPage(SOURCE);
  await apiIn(owner, 'PUT', `/api/pages/${source}/content`, { mode: 'replace', markdown: 'Bu haftanın işleri:' });
});

test.afterAll(async () => {
  await ownerCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('mentioning "Projeler" from a page shows "1 geri bağlantı" on Projeler; the popover opens the linking page', async () => {
  await open(projeler);
  // Nobody links to it yet: nothing under the title.
  await expect(owner.getByTestId('backlinks')).toHaveCount(0);
  await open(source);
  await bodyOf(owner).getByText('Bu haftanın işleri:').click();
  await owner.keyboard.press('End');
  await owner.keyboard.type(` @${tag}`);
  await expect(menu(owner).getByRole('option').first()).toContainText(PROJELER);
  await owner.keyboard.press('Enter');
  await expect(bodyOf(owner).getByTestId('mention')).toContainText(PROJELER);
  // The room's D1 copy (within a second on the e2e timings) writes the link.
  await expect.poll(() => backlinks(projeler), { timeout: 15_000 }).toEqual([source]);

  await open(projeler);
  const count = owner.getByTestId('backlinks-count');
  await expect(count).toHaveText('1 geri bağlantı');
  await count.click();
  const list = owner.getByTestId('backlinks-popover');
  await expect(list.getByTestId('backlink-item')).toHaveText([SOURCE]);
  await list.getByTestId('backlink-item').click();
  await expect(owner).toHaveURL(new RegExp(`/p/${source}`));
  await expect(owner.getByTestId('page-title')).toHaveText(SOURCE);
});

test('a renamed page reads with its new title in a body that mentions it, without a reload (P5b-R45: the body keeps only its id)', async () => {
  await open(source);
  await expect(bodyOf(owner).getByTestId('mention')).toContainText(PROJELER);
  const renamed = `Yeni projeler ${tag}`;
  await apiIn(owner, 'PATCH', `/api/pages/${projeler}`, { title: renamed });
  // The tree's change poll brings the title (every 10 s while the window has focus).
  await expect(bodyOf(owner).getByTestId('mention')).toContainText(renamed, { timeout: 25_000 });
  // Reads outside the editor show the current title too; the stored body never held one.
  const read = await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${source}/content`);
  expect(read.content).toContain(`>${renamed}</mention-page>`);
  await apiIn(owner, 'PATCH', `/api/pages/${projeler}`, { title: PROJELER });
  await expect(bodyOf(owner).getByTestId('mention')).toContainText(PROJELER, { timeout: 25_000 });
});

test('Sayfayı özelleştir › Geri bağlantılar: Genişletilmiş lists them under the title', async () => {
  await open(projeler);
  await owner.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await owner.getByRole('menuitem', { name: 'Sayfayı özelleştir' }).click();
  const dialog = owner.getByRole('dialog', { name: 'Sayfayı özelleştir' });
  await expect(dialog.getByLabel('Geri bağlantılar')).toHaveValue('popover');
  await dialog.getByLabel('Geri bağlantılar').selectOption({ label: 'Genişletilmiş' });
  await owner.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  const expanded = owner.getByTestId('backlinks-expanded');
  await expect(expanded.getByTestId('backlink-item')).toHaveText([SOURCE]);
  await expect(owner.getByTestId('backlinks-count')).toHaveCount(0);
  // Stored for everyone: a reload shows the list under the title again.
  await expect.poll(async () => (await apiIn<{ page: { backlinks: { mode: string } } }>(owner, 'GET', `/api/pages/${projeler}`)).page.backlinks.mode).toBe('expanded');
  await open(projeler);
  await expect(owner.getByTestId('backlinks-expanded').getByTestId('backlink-item')).toHaveText([SOURCE]);
  // Kapalı: nothing under the title.
  await owner.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await owner.getByRole('menuitem', { name: 'Sayfayı özelleştir' }).click();
  await owner.getByRole('dialog', { name: 'Sayfayı özelleştir' }).getByLabel('Geri bağlantılar').selectOption({ label: 'Kapalı' });
  await owner.keyboard.press('Escape');
  await expect(owner.getByTestId('backlinks')).toHaveCount(0);
});
