import { devices, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { anyRow, apiIn, createWatch, OWNER } from './helpers';
import { phoneContext, phoneSignIn, showSidebar, swipe } from './phone-helpers';

// Mobile web plan, Phase 1: the shell on a phone (Chromium emulating a Pixel 7, 412 px wide). The
// project signs in as the owner of the run and works in its own teamspace; createWatch fails the
// run on any console error, CSP violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^phone 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let page: Page;
let ts = '';
let meId = '';

async function newPage(title: string): Promise<string> {
  return (
    await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', {
      parent: { kind: 'teamspace', id: ts },
      title,
    })
  ).page.id;
}

async function privatePage(title: string): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', { parent: { kind: 'private', id: meId }, title })).page.id;
}

/** A signed-in desktop Chromium window of the given size (a mouse, no touch). */
async function desktopWindow(browser: Browser, width: number, height: number) {
  const context = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { width, height }, locale: 'tr-TR' });
  const win = await context.newPage();
  watch(win, 'phone');
  await phoneSignIn(win, OWNER);
  return { context, win };
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ctx = await phoneContext(browser);
  page = await ctx.newPage();
  watch(page, 'phone');
  await phoneSignIn(page, OWNER);
  meId = (await apiIn<{ user: { id: string } }>(page, 'GET', '/auth/me')).user.id;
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

test('at 412 px the sidebar is hidden and ☰ opens it as a drawer', async () => {
  await page.goto('/');
  const sidebar = page.getByTestId('sidebar');
  const opener = page.getByTestId('drawer-button');
  await expect(opener).toBeVisible();
  await expect(sidebar).toBeHidden();
  await expect(page.getByRole('tablist', { name: 'Sekmeler' })).toHaveCount(0);
  await opener.click();
  await expect(sidebar).toBeVisible();
  await expect(page.locator('.drawer')).toHaveAttribute('role', 'dialog');
  await expect(page.getByTestId('main')).toHaveAttribute('inert', '');
  // After its slide-in: at the left edge, 86 % of the screen but at most 340 px wide.
  await expect.poll(async () => Math.round((await page.locator('.drawer').boundingBox())!.x)).toBe(0);
  expect(Math.round((await page.locator('.drawer').boundingBox())!.width)).toBe(Math.min(Math.round(412 * 0.86), 340));
});

test('Escape closes the drawer and focus returns to ☰; the closed drawer is inert', async () => {
  await page.goto('/');
  const opener = page.getByTestId('drawer-button');
  await opener.click();
  await expect(page.getByTestId('sidebar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('sidebar')).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(page.locator('.drawer')).toHaveAttribute('inert', '');
  await expect(page.getByTestId('main')).not.toHaveAttribute('inert', '');
  // A tap on the dimmed page closes it too.
  await opener.click();
  await expect(page.getByTestId('sidebar')).toBeVisible();
  await page.locator('.drawer-scrim').click({ position: { x: 395, y: 400 } });
  await expect(page.getByTestId('sidebar')).toBeHidden();
});

test('picking a page closes the drawer and opens the page', async () => {
  const title = `Çekmece sayfası ${Date.now().toString(36)}`;
  const id = await privatePage(title);
  await page.goto('/');
  await showSidebar(page);
  await anyRow(page, title).first().click();
  await expect(page).toHaveURL(new RegExp(`/p/${id}`));
  await expect(page.getByTestId('sidebar')).toBeHidden();
});

test('the Inbox opens full screen from the drawer', async () => {
  await page.goto('/');
  await showSidebar(page);
  await page
    .getByTestId('sidebar')
    .getByRole('button', { name: /^Gelen Kutusu/ })
    .click();
  const sheet = page.locator('.sheet-layer .popover.sheet.full');
  await expect(sheet).toBeVisible();
  const vp = page.viewportSize()!;
  await expect.poll(async () => Math.round((await sheet.boundingBox())!.height)).toBe(vp.height);
  // One Escape closes the sheet alone; the drawer under it stays.
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('sidebar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('sidebar')).toBeHidden();
});

test('a desktop Chromium window 700 px wide gets the drawer and Escape closes it', async ({ browser }) => {
  const { context, win } = await desktopWindow(browser, 700, 800);
  await expect(win.getByTestId('sidebar')).toBeHidden();
  await win.getByTestId('drawer-button').click();
  await expect(win.getByTestId('sidebar')).toBeVisible();
  // A mouse: hover-only controls keep working (the touch query is false).
  expect(await win.evaluate(() => matchMedia('(hover: none) and (pointer: coarse)').matches)).toBe(false);
  await win.keyboard.press('Escape');
  await expect(win.getByTestId('sidebar')).toBeHidden();
  await context.close();
});

test('at 1280 px the docked sidebar and tab strip are unchanged', async ({ browser }) => {
  const { context, win } = await desktopWindow(browser, 1280, 800);
  await expect(win.getByTestId('sidebar')).toBeVisible();
  await expect(win.getByRole('tablist', { name: 'Sekmeler' })).toBeVisible();
  await expect(win.getByTestId('drawer-button')).toHaveCount(0);
  await expect(win.locator('.drawer')).toHaveCount(0);
  const box = (await win.getByTestId('sidebar').boundingBox())!;
  expect(Math.round(box.width)).toBe(270);
  await context.close();
});

test('the header shows ☰, back and the page title on one line at 412 px', async () => {
  const title = `Çok uzun bir sayfa başlığı ki dar bir ekranda tek satıra sığmaz ${Date.now().toString(36)}`;
  const id = await privatePage(title);
  await page.goto(`/p/${id}`);
  const bar = page.getByTestId('topbar');
  await expect(bar.getByTestId('drawer-button')).toBeVisible();
  await expect(bar.getByRole('button', { name: 'Geri' })).toBeVisible();
  const text = bar.locator('.phone-title-text');
  await expect(text).toHaveText(title);
  const box = (await text.boundingBox())!;
  // One line of 16 px text: it truncates with an ellipsis instead of wrapping.
  expect(box.height).toBeLessThan(30);
  expect(box.x + box.width).toBeLessThanOrEqual(412);
  // The header does not scroll away with the page: it is outside the scroller.
  expect(await bar.evaluate((el) => !el.closest('.page-scroll'))).toBe(true);
  // Home names itself and has no back.
  await page.goto('/');
  await page.getByTestId('drawer-button').click();
  await page.getByTestId('sidebar').getByRole('button', { name: 'Ana sayfa' }).click();
  await expect(bar.locator('.phone-title')).toHaveText('Ana sayfa');
  await expect(bar.getByRole('button', { name: 'Geri' })).toHaveCount(0);
});

test('⋯ › Favorilere ekle stars the page (it appears under Favoriler in the drawer)', async () => {
  const title = `Yıldızlanacak ${Date.now().toString(36)}`;
  const id = await privatePage(title);
  await page.goto(`/p/${id}`);
  await page.getByTestId('phone-more').click();
  await page.getByRole('menuitem', { name: 'Favorilere ekle' }).click();
  await page.getByTestId('drawer-button').click();
  const favorites = page.getByTestId('sidebar').getByRole('region', { name: 'Favoriler' });
  await expect(favorites.locator(`[data-testid="page-row"][data-title="${title}"]`)).toBeVisible();
});

test('⋯ › Paylaş opens the share sheet', async () => {
  const id = await privatePage(`Paylaşılacak ${Date.now().toString(36)}`);
  await page.goto(`/p/${id}`);
  await page.getByTestId('phone-more').click();
  await page.getByRole('menuitem', { name: 'Paylaş' }).click();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('.sheet-title')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});

test('back returns to the previous page', async () => {
  const stamp = Date.now().toString(36);
  const a = await privatePage(`Önceki ${stamp}`);
  const b = await privatePage(`Sonraki ${stamp}`);
  await page.goto(`/p/${a}`);
  await page.getByTestId('drawer-button').click();
  await anyRow(page, `Sonraki ${stamp}`).first().click();
  await expect(page).toHaveURL(new RegExp(`/p/${b}`));
  await page.getByRole('button', { name: 'Geri' }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${a}`));
});
