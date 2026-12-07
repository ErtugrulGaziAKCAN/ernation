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

test('Bitti hides the bar', async () => {
  const id = await newPage(`Bitti ${Date.now().toString(36)}`, 'Bir satır daha');
  await open(page, id);
  await bodyOf(page).locator('.bn-inline-content', { hasText: 'Bir satır' }).tap();
  await expect(bar(page)).toBeVisible();
  await bar(page).getByRole('button', { name: 'Bitti' }).tap();
  await expect(bar(page)).toHaveCount(0);
});
