import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { anyRow, apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';
import { phoneContext, phoneSignIn, showSidebar, smallTargets } from './phone-helpers';

// Mobile web plan, Phase 2: writing on a phone (Chromium emulating a Pixel 7, 412 px wide, touch).
// The owner works on the phone; a member in a desktop window is the second peer who sees what the
// phone typed. createWatch fails the run on any console error, CSP violation or unexpected ≥ 400.

const { watch, errors, unexpected } = createWatch([/^(phone|desk) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let page: Page;
let deskCtx: BrowserContext;
let desk: Page;
let ts = '';
let meId = '';

const editorOf = (p: Page) => p.getByTestId('page-editor');
const bodyOf = (p: Page) => p.getByTestId('editor-body');

async function newPage(title: string, markdown?: string): Promise<string> {
  const id = (await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title })).page.id;
  if (markdown) await apiIn(page, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
  return id;
}

async function open(p: Page, id: string) {
  await p.goto(`/p/${id}`);
  await expect(editorOf(p)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ctx = await phoneContext(browser);
  page = await ctx.newPage();
  watch(page, 'phone');
  await phoneSignIn(page, OWNER);
  meId = (await apiIn<{ user: { id: string } }>(page, 'GET', '/auth/me')).user.id;
  ts = (await apiIn<{ teamspace: { id: string } }>(page, 'POST', '/api/teamspaces', { name: `Yazı Ekibi ${Date.now().toString(36)}`, access: 'open' }))
    .teamspace.id;
  deskCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  desk = await deskCtx.newPage();
  watch(desk, 'desk');
  await signInViaUi(desk, MEMBER);
  await apiIn(desk, 'POST', `/api/teamspaces/${ts}/join`, {});
});

test.afterAll(async () => {
  await ctx.close();
  await deskCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

// ---------- Task 2.1: hover-only controls on touch and 44 px targets ----------

test('the header, the drawer and the page controls have no target under 44 px', async () => {
  const id = await newPage(`Hedefler ${Date.now().toString(36)}`);
  await open(page, id);
  expect(await smallTargets(page.getByTestId('topbar'))).toEqual([]);
  expect(await smallTargets(page.locator('.page-controls'))).toEqual([]);
  await showSidebar(page);
  expect(await smallTargets(page.getByTestId('sidebar'))).toEqual([]);
});

test("a sidebar row's ⋯ is visible without hover and opens its menu sheet", async () => {
  const title = `Satır menüsü ${Date.now().toString(36)}`;
  await newPage(title);
  await page.goto('/');
  await showSidebar(page);
  const row = anyRow(page, title).first();
  const more = row.getByRole('button', { name: /^Sil, kopyala/ });
  await expect(more).toBeVisible();
  await more.click();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet.getByRole('menuitem', { name: 'Favorilere ekle' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});

test('Add icon / Add cover are visible on an empty page', async () => {
  const id = await newPage(`Boş sayfa ${Date.now().toString(36)}`);
  await open(page, id);
  await expect(page.getByRole('button', { name: 'Simge ekle' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Kapak ekle' })).toBeVisible();
  expect(await page.locator('.page-controls').evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
});
