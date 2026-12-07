import { devices, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { seedViewsDb } from './database-fixtures';
import { anyRow, apiIn, createWatch, OWNER } from './helpers';
import { phoneContext, phoneSignIn, keepSessionCookie } from './phone-helpers';

// Mobile web plan, Task 4.5: on a phone the browser's / Android's Back closes the top overlay (the
// drawer, a bottom sheet, a full-screen panel) like a native app. An open overlay owns one history
// entry (ui/overlay-history.ts); closing it any other way removes it, so one Back still leaves the
// page; the row peek's own Back and desktop (no entry at all) are unchanged.

const { watch, errors, unexpected } = createWatch([/^phone 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let page: Page;
let meId = '';
let db = '';
let view = '';

const sheet = () => page.locator('.sheet-layer .popover.sheet');
const drawer = () => page.getByTestId('sidebar');

async function privatePage(title: string): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', { parent: { kind: 'private', id: meId }, title })).page.id;
}
/** Two pages, `a` then `b` in the history, with `b` shown. Returns their ids. */
async function twoPages(): Promise<{ a: string; b: string }> {
  const stamp = Date.now().toString(36);
  const a = await privatePage(`Geri A ${stamp}`);
  const b = await privatePage(`Geri B ${stamp}`);
  await page.goto(`/p/${a}`);
  await expect(page.getByTestId('phone-title')).toContainText(`Geri A ${stamp}`);
  // WebKit logs a console error for a page room that is left while its socket is still connecting.
  await expect(page.getByTestId('page-editor').first()).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await page.getByTestId('drawer-button').click();
  await anyRow(page, `Geri B ${stamp}`).first().click();
  await expect(page).toHaveURL(new RegExp(`/p/${b}`));
  await expect(drawer()).toBeHidden();
  await expect(page.getByTestId('page-editor').first()).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  return { a, b };
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  ctx = await phoneContext(browser);
  page = await ctx.newPage();
  watch(page, 'phone');
  await phoneSignIn(page, OWNER);
  meId = (await apiIn<{ user: { id: string } }>(page, 'GET', '/auth/me')).user.id;
  const ts = (await apiIn<{ teamspace: { id: string } }>(page, 'POST', '/api/teamspaces', { name: `Telefon Geri ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  db = (await seedViewsDb(page, ts)).id;
  view = (await apiIn<{ database: { views: { id: string }[] } }>(page, 'GET', `/api/databases/${db}`)).database.views[0]!.id;
});

test.afterAll(async () => {
  await ctx.close();
});

test.afterAll(() => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('Back closes the open drawer; the address and the page stay', async () => {
  const { b } = await twoPages();
  await page.getByTestId('drawer-button').click();
  await expect(drawer()).toBeVisible();
  await page.goBack();
  await expect(drawer()).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/p/${b}$`));
  await expect(page.getByTestId('main')).not.toHaveAttribute('inert', '');
});

test('picking a page from the drawer adds one entry: one Back returns to the previous page', async () => {
  const { a, b } = await twoPages();
  await expect(page).toHaveURL(new RegExp(`/p/${b}`));
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/p/${a}$`));
  // …and not through a leftover drawer entry: the drawer is closed and a second Back leaves the page too.
  await expect(drawer()).toBeHidden();
});

test('Back closes a bottom sheet; the address stays', async () => {
  const { b } = await twoPages();
  await page.getByTestId('phone-more').click();
  await expect(sheet()).toBeVisible();
  await page.goBack();
  await expect(sheet()).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/p/${b}$`));
});

test('Back closes only the top of two stacked sheets', async () => {
  const { b } = await twoPages();
  await page.getByTestId('phone-more').click();
  await page.getByRole('menuitem', { name: 'Paylaş' }).click();
  await expect(sheet().filter({ has: page.locator('[data-testid="share-list"]') })).toBeVisible();
  await page.goBack();
  await expect(sheet()).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/p/${b}$`));
});

test('closing a sheet with × leaves no entry: one Back goes to the previous page', async () => {
  const { a, b } = await twoPages();
  await page.getByTestId('phone-more').click();
  await expect(sheet()).toBeVisible();
  await sheet().getByRole('button', { name: 'Kapat' }).click();
  await expect(sheet()).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/p/${b}$`));
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/p/${a}$`));
});

test('closing the drawer with Escape or the scrim leaves no entry either', async () => {
  const { a } = await twoPages();
  await page.getByTestId('drawer-button').click();
  await page.keyboard.press('Escape');
  await expect(drawer()).toBeHidden();
  await page.getByTestId('drawer-button').click();
  await page.locator('.drawer-scrim').click({ position: { x: 380, y: 400 } });
  await expect(drawer()).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/p/${a}$`));
});

test('Back closes the full-screen history panel', async () => {
  const { b } = await twoPages();
  await page.getByTestId('phone-more').click();
  await page.getByRole('menuitem', { name: 'Geçmiş', exact: true }).click();
  await expect(page.getByTestId('history-panel')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('history-panel')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/p/${b}$`));
});

test('the row peek still closes with Back, and the comments over it close first', async () => {
  await page.goto(`/p/${db}?v=${encodeURIComponent(view)}`);
  const row = page.locator('tbody tr[data-row]').first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  await row.locator('th [data-testid="db-cell-value"]').tap();
  await expect(page.getByTestId('peek')).toBeVisible();
  // The row's comments open full screen over it: Back closes them, the peek stays.
  await page.getByTestId('peek-comments').tap();
  await expect(page.locator('.comments-panel')).toBeVisible();
  await page.goBack();
  await expect(page.locator('.comments-panel')).toHaveCount(0);
  await expect(page.getByTestId('peek')).toBeVisible();
  await expect(page).toHaveURL(/peek=/);
  await page.goBack();
  await expect(page.getByTestId('peek')).toHaveCount(0);
  await expect(page).not.toHaveURL(/peek=/);
});

test('at desktop width no overlay adds a history entry', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, locale: 'tr-TR' });
  await keepSessionCookie(context);
  const win = await context.newPage();
  watch(win, 'phone');
  await phoneSignIn(win, OWNER);
  const id = (await apiIn<{ page: { id: string } }>(win, 'POST', '/api/pages', { parent: { kind: 'private', id: meId }, title: `Masaüstü ${Date.now().toString(36)}` })).page.id;
  await win.goto(`/p/${id}`);
  await expect(win.getByTestId('topbar')).toBeVisible();
  const length = await win.evaluate(() => history.length);
  await win.getByTestId('topbar').getByRole('button', { name: 'Paylaş', exact: true }).click();
  await expect(win.getByRole('dialog', { name: 'Paylaş' })).toBeVisible();
  expect(await win.evaluate(() => history.length)).toBe(length);
  expect(await win.evaluate(() => (history.state as { ernOverlay?: number } | null)?.ernOverlay)).toBeUndefined();
  await context.close();
});
