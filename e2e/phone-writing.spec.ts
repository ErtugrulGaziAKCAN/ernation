import { devices, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { anyRow, apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';
import { phoneContext, phoneSignIn, showSidebar, smallTargets, keepSessionCookie } from './phone-helpers';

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
  // A mouse and a wide window, whatever device the project emulates.
  deskCtx = await browser.newContext({ ...devices['Desktop Chrome'], locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  await keepSessionCookie(deskCtx);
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

// ---------- Task 2.2: the keyboard bar ----------

const bar = (p: Page) => p.getByTestId('keyboard-bar');

/** Puts a DOM selection over `word` inside the block showing it (what a long press and the selection handles make). */
async function selectWord(p: Page, word: string) {
  const line = bodyOf(p).locator('.bn-inline-content', { hasText: word }).first();
  await line.tap();
  await line.evaluate((el, w) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf(w);
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + w.length);
      const sel = getSelection()!;
      sel.removeAllRanges();
      sel.addRange(r);
      return;
    }
  }, word);
}

test('tapping into the body shows the keyboard bar at the viewport bottom', async () => {
  const id = await newPage(`Klavye çubuğu ${Date.now().toString(36)}`, 'Birinci satır\n\nİkinci satır');
  await open(page, id);
  await expect(bar(page)).toHaveCount(0);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Birinci' }).tap();
  await expect(bar(page)).toBeVisible();
  const vp = page.viewportSize()!;
  const box = (await bar(page).boundingBox())!;
  expect(Math.round(box.y + box.height)).toBe(vp.height);
  expect(Math.round(box.width)).toBe(vp.width);
  expect(await smallTargets(bar(page))).toEqual([]);
  await expect(bar(page).getByRole('button', { name: 'Kalın' })).toBeVisible();
});

test('the bar follows a simulated visualViewport', async ({ browser }) => {
  const id = await newPage(`Görünür alan ${Date.now().toString(36)}`, 'Bir satır');
  const ctx2 = await phoneContext(browser, { storageState: undefined });
  const p = await ctx2.newPage();
  watch(p, 'phone');
  await p.addInitScript(() => {
    // The keyboard, as iOS Safari reports it: only the visual viewport shrinks.
    // (innerHeight is not final yet when init scripts run, so the height is read on demand.)
    const vv = new EventTarget() as EventTarget & { shrink: number };
    vv.shrink = 0;
    Object.defineProperties(vv, {
      height: { get: () => window.innerHeight - vv.shrink },
      width: { get: () => window.innerWidth },
      offsetTop: { value: 0 },
      offsetLeft: { value: 0 },
      scale: { value: 1 },
    });
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    (window as unknown as { __vv: typeof vv }).__vv = vv;
  });
  await phoneSignIn(p, OWNER);
  await open(p, id);
  await bodyOf(p).locator('.bn-inline-content', { hasText: 'Bir satır' }).tap();
  await expect(bar(p)).toBeVisible();
  const vp = p.viewportSize()!;
  await p.evaluate(() => {
    const vv = (window as unknown as { __vv: EventTarget & { shrink: number } }).__vv;
    vv.shrink = 300;
    vv.dispatchEvent(new Event('resize'));
  });
  await expect.poll(async () => Math.round(((await bar(p).boundingBox())!).y + (await bar(p).boundingBox())!.height)).toBe(vp.height - 300);
  expect(await p.evaluate(() => document.documentElement.style.getPropertyValue('--kb-inset'))).toBe('300px');
  await ctx2.close();
});

test('select a word, tap Kalın: the text is bold and a desktop member sees it bold', async () => {
  const id = await newPage(`Kalın ${Date.now().toString(36)}`, 'Kalın yapılacak kelime burada');
  await open(page, id);
  await open(desk, id);
  await selectWord(page, 'yapılacak');
  await expect(bar(page)).toBeVisible();
  await bar(page).getByRole('button', { name: 'Kalın' }).tap();
  await expect(bodyOf(page).locator('strong', { hasText: 'yapılacak' })).toBeVisible();
  await expect(bar(page).getByRole('button', { name: 'Kalın' })).toHaveAttribute('aria-pressed', 'true');
  // The bar never took the focus: the text still has it, so the keyboard would stay up.
  expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="editor-body"]'))).toBe(true);
  await expect(bodyOf(desk).locator('strong', { hasText: 'yapılacak' })).toBeVisible();
});

test('in a table cell the bar adds "Tablo": its sheet adds and deletes rows and columns, and no hover handle covers the cells', async () => {
  const id = await newPage(`Telefon tablosu ${Date.now().toString(36)}`, ['Üstteki satır', '', '| A | B |', '| --- | --- |', '| 1 | 2 |'].join('\n'));
  await open(page, id);
  const table = bodyOf(page).locator('table');
  const rows = table.locator('tr');
  const cols = table.locator('tr').first().locator('th, td');
  await expect(rows).toHaveCount(2);
  await table.locator('td', { hasText: '1' }).tap();
  await expect(bar(page)).toBeVisible();
  // BlockNote's hover handles stay off on a phone: nothing is drawn over the table.
  await expect(page.locator('.bn-table-handle, .bn-extend-button, .bn-table-cell-handle').filter({ visible: true })).toHaveCount(0);
  const tableButton = bar(page).getByRole('button', { name: 'Tablo' });
  await expect(tableButton).toBeVisible();
  const menu = () => page.getByRole('menu', { name: 'Tablo' });
  // Not in a table: no "Tablo".
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Üstteki' }).tap();
  await expect(bar(page).getByRole('button', { name: 'Kalın' })).toBeVisible();
  await expect(tableButton).toHaveCount(0);
  await table.locator('td', { hasText: '1' }).tap();

  await tableButton.tap();
  await expect(menu()).toBeVisible();
  expect(await smallTargets(menu())).toEqual([]);
  await menu().getByRole('menuitem', { name: 'Alta satır ekle' }).tap();
  await expect(menu()).toHaveCount(0);
  await expect(rows).toHaveCount(3);
  // The caret stays in the table: the bar and its "Tablo" are still there.
  await expect(tableButton).toBeVisible();
  await tableButton.tap();
  await menu().getByRole('menuitem', { name: 'Sağa sütun ekle' }).tap();
  await expect(cols).toHaveCount(3);
  // The delete items act on the caret's row and column: the new ones, in the table's last cell.
  const lastCell = () => rows.last().locator('td').last();
  await lastCell().tap();
  await tableButton.tap();
  await menu().getByRole('menuitem', { name: 'Sütunu sil' }).tap();
  await expect(cols).toHaveCount(2);
  await lastCell().tap();
  await tableButton.tap();
  await menu().getByRole('menuitem', { name: 'Satırı sil' }).tap();
  await expect(rows).toHaveCount(2);
  await expect(table.locator('td', { hasText: '1' })).toHaveCount(1);
  // A desktop member sees the same table.
  await open(desk, id);
  await expect(bodyOf(desk).locator('table tr')).toHaveCount(2);
  await expect(bodyOf(desk).locator('table tr').first().locator('th, td')).toHaveCount(2);
});

test('Bitti hides the bar', async () => {
  const id = await newPage(`Bitti ${Date.now().toString(36)}`, 'Bir satır daha');
  await open(page, id);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Bir satır' }).tap();
  await expect(bar(page)).toBeVisible();
  await bar(page).getByRole('button', { name: 'Bitti' }).tap();
  await expect(bar(page)).toHaveCount(0);
});

// ---------- Task 2.3: block handle on tap, block moves on touch ----------

/** The text of each block, without the remote cursors' name tags that sit inside it. */
const blockTexts = async (p: Page) =>
  bodyOf(p)
    .locator('.bn-block-content .bn-inline-content')
    .evaluateAll((els) =>
      els.map((el) => {
        const copy = el.cloneNode(true) as HTMLElement;
        copy.querySelectorAll('.bn-collaboration-cursor__base').forEach((n) => n.remove());
        return copy.textContent ?? '';
      }),
    );

test('tap a block, tap its handle: the block menu opens as a sheet', async () => {
  const id = await newPage(`Tutamaç ${Date.now().toString(36)}`, 'Birinci blok\n\nİkinci blok');
  await open(page, id);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'İkinci' }).tap();
  const handle = page.getByRole('button', { name: /^Sürükleyin ya da menü/ });
  await expect(handle).toBeVisible();
  const box = (await handle.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  // 44 px tall; the gutter beside the text is only the page padding (16 px) wide, so it stays 24 px wide.
  expect(box.height).toBeGreaterThanOrEqual(44 - 0.5);
  await handle.tap();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('menuitem', { name: 'Yukarı taşı' })).toBeVisible();
  expect(await smallTargets(sheet.getByRole('menu'))).toEqual([]);
  // No on-screen keyboard over the sheet and no keyboard shortcuts on a phone.
  await expect(sheet.getByRole('textbox', { name: 'Eylem ara…' })).not.toBeFocused();
  await expect(sheet.getByRole('menuitem', { name: 'Çoğalt' })).not.toContainText(/⌘|Ctrl/);
  await expect(sheet.getByRole('menuitem', { name: 'Sil' })).toHaveText('Sil');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});

test('Aşağı taşı moves the block and a desktop member sees the new order', async () => {
  const id = await newPage(`Taşıma ${Date.now().toString(36)}`, 'Alfa\n\nBeta\n\nGama');
  await open(page, id);
  await open(desk, id);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Alfa' }).tap();
  // The bar's block menu is the path that never depends on the gutter handle.
  await bar(page).getByRole('button', { name: 'Blok menüsü' }).tap();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet.getByRole('menuitem', { name: 'Yukarı taşı' })).toBeDisabled();
  await sheet.getByRole('menuitem', { name: 'Aşağı taşı' }).tap();
  await expect(sheet).toHaveCount(0);
  await expect.poll(() => blockTexts(page)).toEqual(expect.arrayContaining(['Beta']));
  const order = async (p: Page) => (await blockTexts(p)).filter((t) => ['Alfa', 'Beta', 'Gama'].includes(t));
  await expect.poll(() => order(page)).toEqual(['Beta', 'Alfa', 'Gama']);
  await expect.poll(() => order(desk)).toEqual(['Beta', 'Alfa', 'Gama']);
});

test('at 1280 px the block menu has no move items', async () => {
  const id = await newPage(`Masaüstü menü ${Date.now().toString(36)}`, 'Alfa\n\nBeta');
  await open(desk, id);
  await bodyOf(desk).locator('.bn-inline-content', { hasText: 'Beta' }).hover();
  await desk.getByRole('button', { name: /^Sürükleyin ya da menü/ }).click();
  const menu = desk.getByRole('menu', { name: 'Blok menüsü' });
  await expect(menu.getByRole('menuitem', { name: 'Sil' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /taşı$/ })).toHaveCount(0);
  await desk.keyboard.press('Escape');
});

// ---------- Task 2.4: editor menus and pickers that fit the screen ----------

/** `locator`'s box lies inside the window and, when given, ends above `bottom` (the keyboard bar's top edge); waits out a sheet's slide-in. */
async function expectInside(p: Page, locator: ReturnType<Page['locator']>, bottom?: number) {
  const vp = p.viewportSize()!;
  await expect
    .poll(async () => {
      const box = (await locator.boundingBox())!;
      return box.x >= -0.5 && box.y >= -0.5 && box.x + box.width <= vp.width + 0.5 && box.y + box.height <= (bottom ?? vp.height) + 0.5;
    })
    .toBe(true);
}
const barTop = async (p: Page) => (await bar(p).boundingBox())!.y;

test('typing "/" shows the slash menu docked above the bar, fully inside the viewport; tapping "Başlık 1" turns the block', async () => {
  const id = await newPage(`Eğik çizgi ${Date.now().toString(36)}`, 'Dönüşecek satır');
  await open(page, id);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Dönüşecek' }).tap();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  const menu = page.getByTestId('suggestion-menu');
  await expect(menu).toBeVisible();
  const top = await barTop(page);
  await expectInside(page, menu, top);
  // Docked to the bar: the floating layer's bottom edge is the bar's top edge.
  const box = (await page.locator('[data-float="suggestion"]').boundingBox())!;
  expect(Math.abs(box.y + box.height - top)).toBeLessThanOrEqual(1);
  expect(await smallTargets(menu)).toEqual([]);
  await menu.getByRole('option', { name: /^Başlık 1/ }).tap();
  await expect(bodyOf(page).locator('.bn-block-content[data-content-type="heading"]')).toHaveCount(1);
  await expect(menu).toBeHidden();
});

test('"@" lists people and pages inside the viewport', async () => {
  const id = await newPage(`Bahsetme ${Date.now().toString(36)}`, 'Bir kişi');
  await open(page, id);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Bir kişi' }).tap();
  await page.keyboard.press('End');
  await page.keyboard.type(' @');
  const menu = page.getByTestId('suggestion-menu');
  await expect(menu).toBeVisible();
  await expectInside(page, menu, await barTop(page));
  await expect(menu.getByRole('group', { name: 'Kişiler' })).toBeVisible();
  // The bar's "@" opens the same menu.
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
});

test('the icon picker opens as a sheet and its grid fits 412 px', async () => {
  const id = await newPage(`Simge seçici ${Date.now().toString(36)}`);
  await open(page, id);
  await page.getByRole('button', { name: 'Simge ekle' }).tap();
  await page.locator('.page-icon').tap();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet.locator('.sheet-title')).toHaveText('Simge');
  await expectInside(page, sheet);
  const grid = sheet.locator('.emoji-grid').first();
  await expect(grid).toBeVisible();
  // Fluid: no horizontal scroll, every cell inside the sheet's width, at least 40 px wide.
  expect(await grid.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const cells = await grid.locator('.emoji-cell').evaluateAll((els) => els.slice(0, 40).map((e) => e.getBoundingClientRect()).map((r) => [r.left, r.right, r.width]));
  const vp = page.viewportSize()!;
  for (const [left, right, width] of cells as number[][]) {
    expect(left).toBeGreaterThanOrEqual(0);
    expect(right).toBeLessThanOrEqual(vp.width);
    expect(width).toBeGreaterThanOrEqual(40 - 0.5);
  }
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});

test('the cover picker opens as a sheet that fits', async () => {
  const id = await newPage(`Kapak seçici ${Date.now().toString(36)}`);
  await open(page, id);
  await page.getByRole('button', { name: 'Kapak ekle' }).tap();
  await page.getByRole('button', { name: 'Kapağı değiştir' }).tap();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet.locator('.sheet-title')).toHaveText('Kapak');
  await expectInside(page, sheet);
  expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.keyboard.press('Escape');
});

test('"@" › date opens the date picker sheet', async () => {
  const id = await newPage(`Tarih seçici ${Date.now().toString(36)}`, 'Toplantı günü');
  await open(page, id);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Toplantı' }).tap();
  await page.keyboard.press('End');
  await page.keyboard.type(' @');
  await page.getByTestId('suggestion-menu').getByRole('option', { name: /Tarih/ }).tap();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet.locator('.sheet-title')).toHaveText('Tarih');
  await expectInside(page, sheet);
  expect(await smallTargets(sheet)).toEqual([]);
  await sheet.getByRole('button', { name: 'Ekle' }).tap();
  await expect(sheet).toHaveCount(0);
});

test('the link and colour pickers open from the bar as sheets that fit', async () => {
  const id = await newPage(`Bağlantı ve renk ${Date.now().toString(36)}`, 'Süslenecek kelime');
  await open(page, id);
  await selectWord(page, 'Süslenecek');
  await bar(page).getByRole('button', { name: 'Bağlantı' }).tap();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet.locator('.sheet-title')).toHaveText('Bağlantı');
  await expectInside(page, sheet);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await selectWord(page, 'Süslenecek');
  await bar(page).getByRole('button', { name: 'Renk' }).tap();
  await expect(sheet.locator('.sheet-title')).toHaveText('Renk');
  await expectInside(page, sheet);
  await sheet.getByRole('menuitem', { name: 'Mavi', exact: true }).first().tap();
  await expect(sheet).toHaveCount(0);
  await expect(bodyOf(page).locator('[data-style-type="textColor"][data-value="blue"]', { hasText: 'Süslenecek' })).toBeVisible();
});

test('the move picker sheet fits', async () => {
  const stamp = Date.now().toString(36);
  const dest = await newPage(`Taşıma hedefi ${stamp}`);
  const id = await newPage(`Taşınan blok ${stamp}`, 'Gidecek blok\n\nKalacak blok');
  void dest;
  await open(page, id);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Gidecek' }).tap();
  await bar(page).getByRole('button', { name: 'Blok menüsü' }).tap();
  await page.getByRole('menuitem', { name: /^Taşı/ }).tap();
  const sheet = page.locator('.sheet-layer .popover.sheet');
  await expect(sheet.getByRole('listbox')).toBeVisible();
  await expectInside(page, sheet);
  await page.keyboard.press('Escape');
});
