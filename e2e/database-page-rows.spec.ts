import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, row, signInViaUi, teamspaceRow } from './helpers';

// Plan 7 Task 4b: a page dragged onto a database in the sidebar (or moved there with "Taşı")
// becomes its row, and a row dragged out of a table into the sidebar (or moved with "Taşı") becomes
// a page again, as in Notion. The other reader's open view follows live, and their open peek of a
// row that left closes. createWatch fails the run on any console error or unexpected ≥ 400 answer.

// The member's open row hears its database changed and reads its properties once more: the row
// left, so that read is refused (400 not_a_row) and the peek reads the page again and closes.
const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/, /^member 400 GET \/api\/pages\/[0-9a-f-]{36}\/properties$/]);

test.describe.configure({ mode: 'serial' });

const TS = 'Satır Taşıma Ekibi';
const DB = 'Taşıma hedefi';
const PAGE = 'Taşınacak sayfa';
let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let db = '';
let page = '';

const table = (p: Page) => p.getByTestId('db-table');
const rowTitled = (p: Page, title: string) =>
  table(p).locator('tbody tr[data-row]').filter({ has: p.locator(`th[data-property="title"] [data-testid="db-cell-value"]`, { hasText: new RegExp(`^${title}$`) }) });
const toast = (p: Page, text: string) => p.locator('.toast').filter({ hasText: text });
const INTO = 'Sayfa veritabanına satır olarak taşındı.';
const OUT = 'Satır sayfaya dönüştü; alan değerleri kaldırıldı.';

/** A mouse drag from `from` to the middle of `to` (HTML5 drag and drop, as the table's row specs drag). */
async function drag(p: Page, from: Locator, to: Locator) {
  // A sidebar holding other specs' pages may put both rows below the fold: scroll them in first.
  await to.scrollIntoViewIfNeeded();
  await from.scrollIntoViewIfNeeded();
  const a = (await from.boundingBox())!;
  await p.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await p.mouse.down();
  await p.mouse.move(a.x + 30, a.y + 4, { steps: 5 });
  const b = (await to.boundingBox())!;
  await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 10 });
  await p.mouse.up();
}
async function openDb(p: Page) {
  await p.goto(`/p/${db}`);
  await expect(p.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(rowTitled(p, 'İlk satır')).toBeVisible({ timeout: 15_000 });
}
/** "Taşı" in a menu, then the destination picked by search. */
async function moveWith(p: Page, menu: Locator, search: string, dest: string) {
  await menu.getByRole('menuitem', { name: 'Taşı', exact: true }).click();
  const picker = p.getByRole('dialog', { name: 'Taşı' });
  await picker.getByRole('combobox').fill(search);
  await picker.getByRole('option', { name: dest, exact: true }).click();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: TS, access: 'open' })).teamspace.id;
  const parent = { kind: 'teamspace', id: ts };
  db = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent, title: DB, properties: [{ name: 'Durum', type: 'status' }] })).page.id;
  await apiIn(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'İlk satır' }] });
  page = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent, title: PAGE })).page.id;
  await apiIn(owner, 'POST', '/api/pages', { parent: { kind: 'page', id: page }, title: 'Alt not' });
});

test.afterAll(async () => {
  await ownerCtx?.close();
  await memberCtx?.close();
});

test.afterEach(() => {
  expect(errors, errors.join('\n')).toEqual([]);
  expect(unexpected(), unexpected().join('\n')).toEqual([]);
});

test('a page dragged onto a database in the sidebar becomes its row; the other reader’s view follows', async () => {
  await openDb(member);
  await openDb(owner);
  await expect(row(owner, PAGE)).toBeVisible();
  await drag(owner, row(owner, PAGE).locator('> .row'), row(owner, DB).locator('> .row'));
  await expect(toast(owner, INTO)).toBeVisible();
  await expect(rowTitled(owner, PAGE)).toBeVisible();
  // Rows are not in the sidebar: the page left it, with its sub-page.
  await expect(row(owner, PAGE)).toHaveCount(0);
  await expect(row(owner, 'Alt not')).toHaveCount(0);
  // The member's open table hears of it from the Workspace DO.
  await expect(rowTitled(member, PAGE)).toBeVisible({ timeout: 15_000 });
  // It is the same page: its sub-page still hangs under it.
  const kids = await apiIn<{ page: { kind: string; parent_id: string } }>(owner, 'GET', `/api/pages/${page}`);
  expect(kids.page).toMatchObject({ kind: 'row', parent_id: db });
});

test('a row dragged out of the table into the sidebar becomes a page; the member’s peek of it closes', async () => {
  const tr = rowTitled(member, PAGE);
  await tr.hover();
  await tr.getByTestId('db-open-row').click();
  await expect(member.getByTestId('peek')).toBeVisible();

  const handleRow = rowTitled(owner, PAGE);
  await handleRow.hover();
  await drag(owner, handleRow.getByTestId('db-row-handle'), teamspaceRow(owner, TS).locator('> .row'));
  await expect(toast(owner, OUT)).toBeVisible();
  await expect(rowTitled(owner, PAGE)).toHaveCount(0);
  await expect(row(owner, PAGE)).toBeVisible();
  await expect(member.getByTestId('peek')).toHaveCount(0, { timeout: 15_000 });
  await expect(rowTitled(member, PAGE)).toHaveCount(0);
  expect((await apiIn<{ page: { kind: string } }>(owner, 'GET', `/api/pages/${page}`)).page.kind).toBe('page');
});

test('"Taşı" moves a page into a database, and its row back out from the page menu', async () => {
  await row(owner, PAGE).locator('> .row').click({ button: 'right' });
  await moveWith(owner, owner.getByRole('menu', { name: PAGE }), DB.slice(0, 6), DB);
  await expect(toast(owner, INTO)).toBeVisible();
  await expect(rowTitled(owner, PAGE)).toBeVisible();
  await expect(rowTitled(member, PAGE)).toBeVisible({ timeout: 15_000 });

  await owner.goto(`/p/${page}`);
  await expect(owner.getByTestId('page-title')).toHaveText(PAGE, { timeout: 15_000 });
  await owner.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await moveWith(owner, owner.getByRole('menu', { name: PAGE }), TS.slice(0, 8), TS);
  await expect(toast(owner, OUT)).toBeVisible();
  await expect(row(owner, PAGE)).toBeVisible();
  await expect(rowTitled(member, PAGE)).toHaveCount(0, { timeout: 15_000 });
});
