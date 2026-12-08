import { devices, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { anyRow, apiIn, createWatch, MEMBER, OWNER } from './helpers';
import { phoneContext, phoneSignIn, showSidebar, swipe, keepSessionCookie } from './phone-helpers';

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
  await keepSessionCookie(context);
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
  expect(innerWidth).toBe(test.info().project.name === 'phone-webkit' ? 390 : 412); // Pixel 7 / iPhone 14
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
  expect(Math.round((await page.locator('.drawer').boundingBox())!.width)).toBe(Math.min(Math.round(page.viewportSize()!.width * 0.86), 340));
});

test('☰ tapped while the page tree is still loading opens the drawer once it arrives, and it stays open', async () => {
  // The drawer mounts with the tree (shell/Shell.tsx): its mount used to count as a route change and close it.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/tree', async (route) => (await held, route.continue()));
  try {
    await page.goto('/');
    const opener = page.getByTestId('drawer-button');
    await opener.click();
    await expect(page.getByTestId('sidebar')).toHaveCount(0);
    release();
    await expect(page.getByTestId('sidebar')).toBeVisible({ timeout: 15_000 });
    // Still open after the load settles (the first page's address is put back on '/').
    await page.waitForTimeout(1_000);
    await expect(page.getByTestId('sidebar')).toBeVisible();
  } finally {
    release();
    await page.unroute('**/api/tree');
  }
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('sidebar')).toBeHidden();
});

test('Escape closes the drawer and focus returns to ☰; the closed drawer is inert', async () => {
  await page.goto('/');
  const opener = page.getByTestId('drawer-button');
  await showSidebar(page);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('sidebar')).toBeHidden();
  // Focus back on ☰ is a keyboard check: Linux WebKit's headless iPhone emulation does not hold page focus
  // reliably (it failed there on both tries; macOS WebKit passes), and an iPhone has no Escape key.
  if (test.info().project.name !== 'phone-webkit') await expect(opener).toBeFocused();
  await expect(page.locator('.drawer')).toHaveAttribute('inert', '');
  await expect(page.getByTestId('main')).not.toHaveAttribute('inert', '');
  // A tap on the dimmed page closes it too.
  await opener.click();
  await expect(page.getByTestId('sidebar')).toBeVisible();
  await page.locator('.drawer-scrim').click({ position: { x: page.viewportSize()!.width - 12, y: 400 } });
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

async function open(id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('page-editor').first()).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

test('a long title wraps by words, not letters (the title box is ≥ 300 px wide at 412 px)', async () => {
  const id = await privatePage(`Telefonda okunacak uzun bir sayfa başlığı ${Date.now().toString(36)}`);
  await open(id);
  const title = page.getByTestId('page-title');
  const box = (await title.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(300);
  // Words break at spaces: no line holds a lone fragment of a word. The longest word fits a line, so the title is 2-3 lines.
  const lines = await title.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
  expect(lines).toBeLessThanOrEqual(3);
});

test('page text starts 16–24 px from the left edge', async () => {
  const id = await privatePage(`Okuma düzeni ${Date.now().toString(36)}`);
  await apiIn(page, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown: 'Telefonda okunan bir paragraf.' });
  await open(id);
  const x = await page
    .getByTestId('editor-body')
    .locator('.bn-block-content')
    .first()
    .evaluate((el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      return r.getBoundingClientRect().left;
    });
  expect(x).toBeGreaterThanOrEqual(16);
  expect(x).toBeLessThanOrEqual(24);
});

test('an inline table scrolls inside the text column (its left edge equals the text’s)', async () => {
  const id = await privatePage(`Satır içi tablo ${Date.now().toString(36)}`);
  await apiIn(page, 'POST', '/api/databases', {
    parent: { kind: 'page', id },
    title: 'Dar ekran tablosu',
    inline: true,
    properties: [
      { name: 'Birinci sütun', type: 'rich_text' },
      { name: 'İkinci sütun', type: 'rich_text' },
      { name: 'Üçüncü sütun', type: 'rich_text' },
    ],
  });
  await open(id);
  const block = page.getByTestId('editor-body').getByTestId('database-block').first();
  await expect(block).toBeVisible();
  // The title's text, as the page's text starts (the title box has 8 px of padding).
  const textLeft = await page.getByTestId('page-title').evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    return r.getBoundingClientRect().left;
  });
  const box = (await block.boundingBox())!;
  // Inside the column: from the text's left edge, not wider than the screen, and the page itself does not scroll sideways.
  expect(Math.abs(box.x - textLeft)).toBeLessThanOrEqual(2);
  expect(box.x + box.width).toBeLessThanOrEqual(412 + 0.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('the history panel opens full screen and closes', async () => {
  const id = await privatePage(`Geçmişi olan ${Date.now().toString(36)}`);
  await open(id);
  await page.getByTestId('phone-more').click();
  await page.getByRole('menuitem', { name: 'Geçmiş' }).click();
  const panel = page.getByTestId('history-panel');
  await expect(panel).toBeVisible();
  const vp = page.viewportSize()!;
  const box = (await panel.boundingBox())!;
  expect(Math.round(box.width)).toBe(vp.width);
  expect(Math.round(box.height)).toBe(vp.height);
  await panel.getByRole('button', { name: 'Kapat' }).click();
  await expect(panel).toHaveCount(0);
});

test('⋯ › Yorumlar opens the comments full screen; Escape and the close button close it', async () => {
  const id = await privatePage(`Yorumlanacak ${Date.now().toString(36)}`);
  await open(id);
  await page.getByTestId('phone-more').click();
  await page.getByRole('menuitem', { name: /^Yorumlar/ }).click();
  const panel = page.getByTestId('comments-panel');
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('role', 'dialog');
  await expect(panel).toHaveAttribute('aria-modal', 'true');
  const vp = page.viewportSize()!;
  const box = (await panel.boundingBox())!;
  expect(Math.round(box.x)).toBe(0);
  expect(Math.round(box.width)).toBe(vp.width);
  expect(Math.round(box.height)).toBe(vp.height);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  // The same again, closed with its own button; focus goes back to the page's ⋯.
  await page.getByTestId('phone-more').click();
  await page.getByRole('menuitem', { name: /^Yorumlar/ }).click();
  await expect(panel).toBeVisible();
  await page.getByTestId('comments-panel-close').click();
  await expect(panel).toHaveCount(0);
});

test('a new page discussion can be written and sent with the on-screen keyboard (fill + tap Send), and a desktop member sees it', async ({ browser }) => {
  const id = await privatePage(`Tartışılacak ${Date.now().toString(36)}`);
  // Share it with the member so a desktop browser can watch.
  const member = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, locale: 'tr-TR' });
  await keepSessionCookie(member);
  const watcher = await member.newPage();
  watch(watcher, 'phone');
  await phoneSignIn(watcher, MEMBER);
  const memberId = (await apiIn<{ user: { id: string } }>(watcher, 'GET', '/auth/me')).user.id;
  await apiIn(page, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  await open(id);
  await watcher.goto(`/p/${id}`);
  await expect(watcher.getByTestId('page-editor').first()).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });

  await page.getByTestId('page-title').hover();
  await page.getByTestId('page-comment-add').click();
  const discussion = page.getByTestId('page-discussion');
  const box = discussion.getByTestId('page-discussion-composer').locator('[contenteditable="true"]');
  await box.click();
  await page.keyboard.insertText('Telefondan yazılan genel not');
  await page.getByTestId('page-discussion').getByRole('button', { name: 'Gönder' }).click();
  await expect(discussion.getByTestId('comment-thread')).toContainText('Telefondan yazılan genel not');
  await expect(watcher.getByTestId('page-discussion').getByTestId('comment-thread')).toContainText('Telefondan yazılan genel not', { timeout: 10_000 });
  await member.close();
});

test('the header shows who else is on the page; a tap lists them in a sheet', async ({ browser }) => {
  const id = await privatePage(`Birlikte ${Date.now().toString(36)}`);
  const member = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, locale: 'tr-TR' });
  await keepSessionCookie(member);
  const watcher = await member.newPage();
  watch(watcher, 'phone');
  await phoneSignIn(watcher, MEMBER);
  const memberId = (await apiIn<{ user: { id: string } }>(watcher, 'GET', '/auth/me')).user.id;
  await apiIn(page, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'view' });
  await open(id);
  await watcher.goto(`/p/${id}`);

  const presence = page.getByTestId('topbar').getByTestId('presence');
  await expect(presence).toHaveAttribute('aria-label', 'Sayfadaki kişiler: 1', { timeout: 15_000 });
  const box = (await presence.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(43.5);
  expect(box.width).toBeGreaterThanOrEqual(43.5);
  // The title keeps its line: the header does not grow past the screen.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await presence.click();
  const row = page.getByTestId('presence-list').getByRole('button', { name: 'Üye Kişi bakıyor' });
  await expect(row).toBeVisible();
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await row.click();
  await expect(page.getByTestId('presence-list')).toHaveCount(0);
  // The member leaves: the button goes.
  await member.close();
  await expect(presence).toHaveCount(0, { timeout: 15_000 });
});

test('GET /manifest.webmanifest answers 200 with a manifest content type', async () => {
  const res = await page.request.get('/manifest.webmanifest');
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/manifest\+json|application\/json/);
  expect((await res.json()).display).toBe('standalone');
  // The page links it and its theme colour is the light page colour (on a fresh page: no page room is mid-connect when it is left).
  const fresh = await ctx.newPage();
  watch(fresh, 'phone');
  await fresh.goto('/');
  await expect(fresh.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
  // The built CSS is minified, so the computed --bg may read #fff.
  await expect(fresh.locator('meta[name="theme-color"]')).toHaveAttribute('content', /^#(fff|ffffff)$/i);
  await expect(fresh.getByTestId('main')).toBeVisible();
  await fresh.close();
});
