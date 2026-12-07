import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, OWNER } from './helpers';
import { phoneContext, phoneSignIn, showSidebar, swipe } from './phone-helpers';

// Mobile web plan, Phase 1: the shell on a phone (Chromium emulating a Pixel 7, 412 px wide). The
// project signs in as the owner of the run and works in its own teamspace; createWatch fails the
// run on any console error, CSP violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^phone 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let page: Page;
let ts = '';

async function newPage(title: string): Promise<string> {
  return (
    await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', {
      parent: { kind: 'teamspace', id: ts },
      title,
    })
  ).page.id;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ctx = await phoneContext(browser);
  page = await ctx.newPage();
  watch(page, 'phone');
  await phoneSignIn(page, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(page, 'POST', '/api/teamspaces', { name: `Telefon Ekibi ${Date.now().toString(36)}`, access: 'closed' }))
    .teamspace.id;
});

test.afterAll(async () => {
  await ctx.close();
});

test.afterAll(() => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('at 412 px the page has no horizontal overflow (scrollWidth ≤ innerWidth)', async () => {
  await page.goto('/');
  await expect(page.getByTestId('main')).toBeVisible();
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(innerWidth).toBe(412);
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
});

test('a focused input has a computed font-size ≥ 16px', async ({ browser }) => {
  // The sign-in form, as a signed-out phone sees it.
  const out = await phoneContext(browser);
  const anon = await out.newPage();
  watch(anon, 'phone');
  await anon.goto('/login');
  const input = anon.getByLabel('E-posta');
  await input.focus();
  const size = await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(16);
  await out.close();
});

test('the workspace menu opens as a bottom sheet and a downward swipe on its handle closes it', async () => {
  await page.goto('/');
  await showSidebar(page);
  await page.getByRole('button', { name: 'Çalışma alanı menüsü' }).click();
  const layer = page.locator('.sheet-layer');
  await expect(layer).toBeVisible();
  const panel = layer.locator('.popover.sheet');
  const box = (await panel.boundingBox())!;
  const vp = page.viewportSize()!;
  // A bottom sheet: it fills the width and rests on the bottom edge.
  expect(Math.round(box.width)).toBe(vp.width);
  await expect
    .poll(async () => {
      const b = (await panel.boundingBox())!;
      return Math.round(b.y + b.height);
    })
    .toBe(vp.height); // after its slide-in
  await expect(layer.locator('.sheet-title')).toHaveText('Çalışma alanı menüsü');
  await swipe(layer.locator('.sheet-head'), { x: 100, y: 10 }, { x: 100, y: 200 });
  await expect(layer).toHaveCount(0);
});

test('settings opens full screen with its tab strip', async () => {
  await page.goto('/');
  await showSidebar(page);
  await page.getByRole('button', { name: 'Çalışma alanı menüsü' }).click();
  await page.getByRole('menuitem', { name: 'Ayarlar' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ayarlar' });
  await expect(dialog).toBeVisible();
  const box = (await dialog.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(Math.round(box.width)).toBe(vp.width);
  expect(Math.round(box.height)).toBe(vp.height);
  await expect(dialog.getByRole('tablist')).toHaveAttribute('aria-orientation', 'horizontal');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('quick find opens full screen and a result opens the page', async () => {
  const word = `Telefonda${Date.now().toString(36)}`;
  const id = await newPage(`${word} aranan sayfa`);
  await page.goto('/');
  await showSidebar(page);
  await page.getByTestId('sidebar').getByRole('button', { name: 'Ara' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ara' });
  await expect(dialog).toBeVisible();
  const box = (await dialog.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(Math.round(box.width)).toBe(vp.width);
  expect(Math.round(box.height)).toBe(vp.height);
  await page.keyboard.type(word);
  await dialog.locator('.search-item', { hasText: `${word} aranan sayfa` }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${id}`));
  await expect(dialog).toHaveCount(0);
});
