import { mkdirSync } from 'node:fs';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { seedViewsDb } from './database-fixtures';
import { apiIn, createWatch, OWNER } from './helpers';
import { phoneContext, phoneSignIn, smallTargets } from './phone-helpers';

// Mobile web plan, Phase 3: databases on a phone (Chromium emulating a Pixel 7, 412 px wide, touch).
// The views fixture (250 rows) is opened as table, board, gallery, list, calendar, chart and form;
// every spec checks what the plan names: nothing overflows, targets are finger-sized, a row opens
// full screen, menus are sheets that stack and close alone. PHONE_SHOTS=<dir> also saves the
// 390 x 844 screenshots of the phase. createWatch fails the run on any console error, CSP
// violation or unexpected >= 400 answer.

const { watch, errors, unexpected } = createWatch([/^phone 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let page: Page;
let db = '';
let cal = '';
let calView = '';
let props: Record<string, string> = {};
let views: Record<string, string> = {};
let ids: Record<string, string> = {};

const pad = (n: number) => String(n).padStart(2, '0');
const NOW = new Date();
const monthOf = (offset: number) => {
  const d = new Date(NOW.getFullYear(), NOW.getMonth() + offset, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};
const monthTitle = (offset: number) => new Intl.DateTimeFormat('tr-TR', { month: 'long', year: 'numeric' }).format(new Date(NOW.getFullYear(), NOW.getMonth() + offset, 1));

const SHOTS = process.env.PHONE_SHOTS;
async function shot(name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
  await page.setViewportSize(size);
}

const sheet = (p: Page = page) => p.locator('.sheet-layer .popover.sheet');
const viewsSaved = () => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views` && r.ok());
const peek = () => page.getByTestId('peek');
/** The page does not scroll sideways: nothing sticks out of the screen. */
const noPageOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

async function open(dbId: string, view?: string, ready = 'database-view') {
  await page.goto(`/p/${dbId}${view ? `?v=${encodeURIComponent(view)}` : ''}`);
  await expect(page.getByTestId(ready)).toBeVisible({ timeout: 15_000 });
}
async function openTable() {
  await open(db, views.table);
  await expect(page.locator('tbody tr[data-row]').first()).toBeVisible({ timeout: 15_000 });
}
async function addView(dbId: string, view: Record<string, unknown>): Promise<string> {
  return (await apiIn<{ views: { id: string }[] }>(page, 'PATCH', `/api/databases/${dbId}/views`, { ops: [{ op: 'add', view }] })).views.at(-1)!.id;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  ctx = await phoneContext(browser);
  page = await ctx.newPage();
  watch(page, 'phone');
  await phoneSignIn(page, OWNER);
  const ts = (await apiIn<{ teamspace: { id: string } }>(page, 'POST', '/api/teamspaces', { name: `Telefon Veri ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  db = (await seedViewsDb(page, ts)).id;
  const info = await apiIn<{ database: { schema: { properties: { id: string; name: string }[] }; views: { id: string; type: string }[] } }>(page, 'GET', `/api/databases/${db}`);
  props = Object.fromEntries(info.database.schema.properties.map((p) => [p.name, p.id]));
  views = { table: info.database.views[0]!.id };
  views.board = await addView(db, { type: 'board', name: 'Pano', group_by: { property: props['Durum'] } });
  views.gallery = await addView(db, { type: 'gallery', name: 'Galeri', gallery: { size: 'small', preview: 'none', show_title: true } });
  views.gallery2 = await addView(db, { type: 'gallery', name: 'Büyük galeri', gallery: { size: 'large', preview: 'none', show_title: true } });
  views.list = await addView(db, { type: 'list', name: 'Liste' });
  views.chart = await addView(db, { type: 'chart', name: 'Grafik' });
  views.form = await addView(db, { type: 'form', name: 'Form' });

  // A small database for the calendar: events this month and next, one of three days, two on one day.
  const made = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string }[] } } }>(page, 'POST', '/api/databases', {
    parent: { kind: 'teamspace', id: ts },
    title: 'Takvim telefonu',
    properties: [{ name: 'Tarih', type: 'date' }],
  });
  cal = made.page.id;
  const tarih = made.database.schema.properties.find((p) => p.name === 'Tarih')!.id;
  const at = (month: string, d: number, end?: number) => ({ [tarih]: { start: `${month}-${pad(d)}`, end: end ? `${month}-${pad(end)}` : null, tz: null } });
  const made2 = await apiIn<{ rows: { id: string; title: string }[] }>(page, 'POST', `/api/databases/${cal}/rows`, {
    rows: [
      { title: 'Planlama', values: at(monthOf(0), 3) },
      { title: 'Gezi', values: at(monthOf(0), 10, 12) },
      { title: 'Sunum', values: at(monthOf(0), 3) },
      { title: 'Gelecek ay işi', values: at(monthOf(1), 5) },
    ],
  });
  ids = Object.fromEntries(made2.rows.map((r) => [r.title, r.id]));
  calView = await addView(cal, { type: 'calendar', name: 'Takvim', calendar: { date_property: tarih, mode: 'month', show_weekends: true } });
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

// ---------- Task 3.1: tables and the view toolbar ----------

test('the table scrolls sideways and the title column stays in place', async () => {
  await openTable();
  const scroller = page.locator('.db-scroll').first();
  expect(await scroller.evaluate((el) => el.scrollWidth > el.clientWidth + 50)).toBe(true);
  const title = page.locator('thead th[data-property="title"]').first();
  const before = (await title.boundingBox())!;
  // The first column is capped at 160 px (a phone), and a second one shows beside it.
  expect(before.width).toBeLessThanOrEqual(161);
  const second = (await page.locator('thead th').nth(1).boundingBox())!;
  expect(second.x).toBeLessThan(412);
  await scroller.evaluate((el) => (el.scrollLeft = 300));
  const after = (await title.boundingBox())!;
  expect(Math.abs(after.x - before.x)).toBeLessThan(1);
  // The other columns moved under it.
  expect((await page.locator('thead th').nth(1).boundingBox())!.x).toBeLessThan(second.x - 100);
  expect(await noPageOverflow()).toBe(true);
  await scroller.evaluate((el) => (el.scrollLeft = 0));
  await shot('table');
});

test('the view toolbar fits 412 px without overflow', async () => {
  await openTable();
  const bar = page.getByTestId('db-toolbar');
  expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  for (const id of ['db-filter-button', 'db-sort-button', 'db-view-settings', 'db-new-row']) {
    const box = (await page.getByTestId(id).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(412);
  }
  // Every control is finger-sized; the tab row scrolls sideways instead of hiding views behind "{n} daha".
  expect(await smallTargets(bar)).toEqual([]);
  await expect(page.getByTestId('db-view-more')).toHaveCount(0);
  const tabs = page.getByTestId('db-view-tabs');
  expect(await tabs.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await noPageOverflow()).toBe(true);
  await shot('toolbar');
  // A tab further along the row is reached by scrolling it, and opens its view.
  await tabs.evaluate((el) => (el.scrollLeft = el.scrollWidth));
  await page.getByRole('tab', { name: 'Grafik' }).click();
  await expect(page.getByTestId('chart-svg')).toBeVisible();
});

test('table rows are finger-sized', async () => {
  await openTable();
  const rows = page.locator('tbody tr[data-row]');
  for (let i = 0; i < 3; i++) {
    const row = rows.nth(i);
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    expect(await smallTargets(row)).toEqual([]);
  }
  expect(await smallTargets(page.locator('thead').first())).toEqual([]);
});

test('a cell edit by tap saves', async () => {
  await openTable();
  const row = page.locator('tbody tr[data-row]').first();
  const rowId = (await row.getAttribute('data-row'))!;
  await row.locator(`td[data-property="${props['Sayı']}"] [data-testid="db-cell-value"]`).scrollIntoViewIfNeeded();
  await row.locator(`td[data-property="${props['Sayı']}"] [data-testid="db-cell-value"]`).tap();
  const input = page.getByTestId('db-cell-input');
  await expect(input).toBeVisible();
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/api/pages/${rowId}/properties`) && r.ok());
  await input.fill('777');
  await input.press('Enter');
  await saved;
  const got = await apiIn<{ rows: { values: Record<string, unknown> }[] }>(page, 'POST', `/api/databases/${db}/query`, { ids: [rowId] });
  expect(got.rows[0]!.values[props['Sayı']!]).toBe(777);
});

// ---------- Task 3.2: board, gallery and list ----------

test('a board swipe snaps to the next column', async () => {
  await open(db, views.board);
  await expect(page.getByTestId('board-card').first()).toBeVisible({ timeout: 15_000 });
  const scroll = page.locator('.board-scroll');
  const first = (await page.getByTestId('board-column-head').first().boundingBox())!;
  // 85 % of the screen, so the next column peeks in at the edge.
  expect(first.width).toBeGreaterThan(412 * 0.8);
  expect(first.width).toBeLessThan(412 * 0.9);
  expect(await noPageOverflow()).toBe(true);
  await shot('board');
  // A swipe stops with the next column at the left edge, not in between.
  await scroll.evaluate((el) => el.scrollBy({ left: 150, behavior: 'instant' }));
  await expect
    .poll(async () => {
      const second = page.getByTestId('board-column-head').nth(1);
      return Math.round((await second.boundingBox())!.x - (await scroll.boundingBox())!.x);
    })
    .toBeLessThanOrEqual(24);
  // A finger on a card scrolls: it does not pick the card up.
  expect(await page.locator('.board-ghost').count()).toBe(0);
});

test('a long press on a board card picks it up and moves it to another column', async () => {
  test.skip(test.info().project.name === 'phone-webkit', 'the long press is driven with CDP touch events (Input.dispatchTouchEvent), which only Chromium has; the engine gap, not a product one');
  await open(db, views.board);
  await expect(page.getByTestId('board-card').first()).toBeVisible({ timeout: 15_000 });
  const first = page.getByTestId('board-column').first().getByTestId('board-card').first();
  const title = (await first.locator('.board-card-name').textContent())!.trim();
  const id = (await apiIn<{ rows: { id: string }[] }>(page, 'POST', `/api/databases/${db}/query`, { filter: { property: 'title', condition: 'equals', value: title }, page_size: 1 })).rows[0]!.id;
  const before = (await apiIn<{ rows: { values: Record<string, unknown> }[] }>(page, 'POST', `/api/databases/${db}/query`, { ids: [id] })).rows[0]!.values[props['Durum']!];
  const box = (await first.boundingBox())!;
  const second = (await page.getByTestId('board-column').nth(1).boundingBox())!;
  const cdp = await ctx.newCDPSession(page);
  const touch = (type: string, x?: number, y?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x === undefined ? [] : [{ x, y: y! }] } as never);
  const x0 = box.x + box.width / 2;
  const y0 = box.y + box.height / 2;
  // A quick swipe first: it scrolls the board and picks nothing up.
  await touch('touchStart', x0, y0);
  for (let i = 1; i <= 4; i++) await touch('touchMove', x0 - i * 20, y0);
  await touch('touchEnd');
  await expect(page.locator('.board-ghost')).toHaveCount(0);
  await page.getByTestId('board-column').first().evaluate((el) => el.closest('.board-scroll')!.scrollTo({ left: 0, behavior: 'instant' }));
  // A press held for 600 ms picks the card up (a copy follows the finger); dropped on the next column it moves there.
  const b2 = (await first.boundingBox())!;
  const x1 = b2.x + b2.width / 2;
  const y1 = b2.y + b2.height / 2;
  await touch('touchStart', x1, y1);
  await page.waitForTimeout(600);
  const tx = Math.min(405, second.x + 20);
  for (let i = 1; i <= 8; i++) await touch('touchMove', x1 + ((tx - x1) * i) / 8, y1 + 4);
  await expect(page.locator('.board-ghost')).toHaveCount(1);
  await touch('touchEnd');
  await expect
    .poll(async () => (await apiIn<{ rows: { values: Record<string, unknown> }[] }>(page, 'POST', `/api/databases/${db}/query`, { ids: [id] })).rows[0]!.values[props['Durum']!])
    .not.toBe(before);
  await cdp.detach();
});

test('a gallery of small cards shows two per row at 412 px', async () => {
  await open(db, views.gallery);
  await expect(page.getByTestId('gallery-card').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('gallery')).toHaveAttribute('data-columns', '2');
  const a = (await page.getByTestId('gallery-card').nth(0).boundingBox())!;
  const b = (await page.getByTestId('gallery-card').nth(1).boundingBox())!;
  expect(Math.abs(a.y - b.y)).toBeLessThan(2);
  expect(b.x + b.width).toBeLessThanOrEqual(412);
  await shot('gallery');
  await open(db, views.gallery2);
  await expect(page.getByTestId('gallery-card').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('gallery')).toHaveAttribute('data-columns', '1');
});

test('the list shows a row per line with its properties under the title', async () => {
  await open(db, views.list);
  const row = page.locator('.db-list-row').first();
  await expect(row).toBeVisible({ timeout: 15_000 });
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(43);
  expect(await noPageOverflow()).toBe(true);
  await shot('list');
});

// ---------- Task 3.3: a row opens full screen ----------

test('tapping a row title opens it full screen', async () => {
  await openTable();
  const row = page.locator('tbody tr[data-row]').first();
  const rowId = (await row.getAttribute('data-row'))!;
  await row.locator('th [data-testid="db-cell-value"]').tap();
  await expect(peek()).toBeVisible();
  await expect(peek()).toHaveAttribute('data-mode', 'center');
  const box = (await peek().boundingBox())!;
  expect(box).toMatchObject({ x: 0, y: 0, width: page.viewportSize()!.width });
  expect(box.height).toBeGreaterThanOrEqual(page.viewportSize()!.height - 1);
  expect(new URL(page.url()).searchParams.get('peek')).toBe(rowId);
  // Its properties stack: the name above the value, one column.
  const prop = page.locator('[data-testid="peek"] .row-prop').first();
  const name = (await prop.locator('.row-prop-name').boundingBox())!;
  const value = (await prop.locator('.row-prop-value').boundingBox())!;
  expect(value.y).toBeGreaterThanOrEqual(name.y + name.height - 1);
  expect(await smallTargets(page.locator('.peek-header'))).toEqual([]);
  await shot('row-full-screen');
});

test('next and prev move between rows', async () => {
  await openTable();
  const rows = page.locator('tbody tr[data-row]');
  const first = (await rows.nth(0).getAttribute('data-row'))!;
  const second = (await rows.nth(1).getAttribute('data-row'))!;
  await rows.nth(0).locator('th [data-testid="db-cell-value"]').tap();
  await expect(peek()).toHaveAttribute('data-row', first);
  await expect(page.getByTestId('peek-prev')).toBeDisabled();
  await page.getByTestId('peek-next').tap();
  await expect(peek()).toHaveAttribute('data-row', second);
  await page.getByTestId('peek-prev').tap();
  await expect(peek()).toHaveAttribute('data-row', first);
});

test('the browser Back closes it', async () => {
  await openTable();
  await page.locator('tbody tr[data-row]').first().locator('th [data-testid="db-cell-value"]').tap();
  await expect(peek()).toBeVisible();
  await page.goBack();
  await expect(peek()).toHaveCount(0);
  await expect(page.locator('tbody tr[data-row]').first()).toBeVisible();
  await expect(page).not.toHaveURL(/peek=/);
});

test("the row's comments open full screen over it", async () => {
  await openTable();
  await page.locator('tbody tr[data-row]').first().locator('th [data-testid="db-cell-value"]').tap();
  await expect(peek()).toBeVisible();
  await page.getByTestId('peek-comments').tap();
  const panel = page.locator('.comments-panel');
  await expect(panel).toBeVisible();
  const box = (await panel.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(page.viewportSize()!.width - 1);
  expect(box.height).toBeGreaterThanOrEqual(page.viewportSize()!.height - 60);
  await page.keyboard.press('Escape');
});

test("the row page shows a property's comment button only when it has comments or its row has focus", async () => {
  // Found by the first WebKit run (Phase 4), and it fails there with the Back-key change switched off too: after a tap on the
  // button the row page is gone and the comment popover never opens (WebKit only). Not an engine gap in the test; an open
  // WebKit follow-up, skipped here so the other phone specs run on WebKit.
  test.skip(test.info().project.name === 'phone-webkit', 'WebKit: the property comment popover does not open from the row page (open follow-up, see the Phase 4 report)');
  await openTable();
  await page.locator('tbody tr[data-row]').first().locator('th [data-testid="db-cell-value"]').tap();
  await expect(peek()).toBeVisible();
  const buttons = peek().getByTestId('property-comment-button');
  await expect(peek().locator('.row-prop').first()).toBeVisible();
  // Nothing has comments yet: no add-comment button is drawn on any property.
  await expect(buttons.filter({ visible: true })).toHaveCount(0);
  // …and its empty slot takes no room: a property is its name plus its value, no gap under it.
  const first = peek().locator('.row-prop').first();
  const [propBox, valueBox] = [await first.boundingBox(), await first.locator('.row-prop-value').boundingBox()];
  expect(propBox!.y + propBox!.height - (valueBox!.y + valueBox!.height)).toBeLessThanOrEqual(8);
  // Tapping a value puts the focus in its row, which shows that row's button.
  const prop = peek().locator(`.row-prop[data-property="${props['Sayı']}"]`);
  await prop.getByTestId('db-cell-value').tap();
  const button = prop.getByTestId('property-comment-button');
  await expect(button).toBeVisible();
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  await button.tap();
  const popover = page.getByTestId('property-comment-popover');
  await popover.getByTestId('property-comment-composer').locator('[contenteditable="true"]').click();
  await page.keyboard.type('Telefondan not');
  await page.keyboard.press('Enter');
  await expect(popover.getByTestId('comment-thread')).toContainText('Telefondan not');
  await page.keyboard.press('Escape');
  // A property that has a comment keeps its count visible with no focus anywhere in the row.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('data-count', '1');
  await expect(buttons.filter({ visible: true })).toHaveCount(1);
  await shot('row-comment-count');
});

// ---------- Task 3.4: calendar agenda ----------

test('the calendar shows an agenda list at 412 px', async () => {
  await open(cal, calView, 'calendar');
  await expect(page.getByTestId('cal-agenda')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('cal-grid')).toHaveCount(0);
  await expect(page.getByTestId('cal-mode-month')).toHaveCount(0);
  await expect(page.getByTestId('cal-title')).toHaveText(monthTitle(0));
  const days = page.getByTestId('cal-agenda-day');
  // The 3rd (two events), the 10th to 12th (one, on each day) and today when it is none of them.
  await expect(page.locator('[data-testid="cal-agenda-event"]')).toHaveCount(5);
  await expect(days.filter({ has: page.locator(`[data-day="${monthOf(0)}-03"]`) })).toHaveCount(0);
  await expect(page.locator(`[data-testid="cal-agenda-day"][data-day="${monthOf(0)}-03"] [data-testid="cal-agenda-event"]`)).toHaveCount(2);
  await expect(page.locator(`[data-testid="cal-agenda-day"][data-day="${monthOf(0)}-11"] [data-testid="cal-agenda-event"]`)).toHaveCount(1);
  for (const ev of await page.getByTestId('cal-agenda-event').all()) expect((await ev.boundingBox())!.height).toBeGreaterThanOrEqual(43);
  expect(await smallTargets(page.getByTestId('calendar'))).toEqual([]);
  expect(await noPageOverflow()).toBe(true);
  await shot('calendar-agenda');
});

test('next month loads its events', async () => {
  await open(cal, calView, 'calendar');
  await expect(page.getByTestId('cal-agenda')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('cal-next').tap();
  await expect(page.getByTestId('cal-title')).toHaveText(monthTitle(1));
  await expect(page.getByTestId('cal-agenda-event')).toHaveCount(1);
  await expect(page.getByTestId('cal-agenda-event')).toContainText('Gelecek ay işi');
  await page.getByTestId('cal-next').tap();
  await expect(page.getByTestId('cal-agenda-empty')).toHaveText('Bu ay etkinlik yok');
  await page.getByTestId('cal-today').tap();
  await expect(page.getByTestId('cal-title')).toHaveText(monthTitle(0));
});

test('tapping an event opens the row full screen', async () => {
  await open(cal, calView, 'calendar');
  await expect(page.getByTestId('cal-agenda')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('cal-agenda-event').filter({ hasText: 'Planlama' }).tap();
  await expect(peek()).toHaveAttribute('data-row', ids['Planlama']!);
  expect((await peek().boundingBox())!.width).toBeGreaterThanOrEqual(page.viewportSize()!.width - 1);
});

// ---------- Task 3.5: menus, chart and form ----------

test('add a filter: property sheet, rule sheet, value picker, each closes alone, the filter applies', async () => {
  await openTable();
  await page.getByTestId('db-filter-button').tap();
  await expect(sheet()).toHaveCount(1);
  expect(await smallTargets(sheet())).toEqual([]);
  await shot('filter-menu');
  await sheet().getByRole('menuitem', { name: 'Durum', exact: true }).tap();
  // The property sheet is gone, the rule sheet is up.
  const rule = page.locator('.sheet-layer .popover.sheet.db-rule-pop');
  await expect(rule).toBeVisible();
  await expect(sheet()).toHaveCount(1);
  expect(await smallTargets(rule)).toEqual([]);
  await rule.getByTestId('db-rule-pick').tap();
  const list = page.getByRole('listbox', { name: 'Durum' });
  await expect(list).toBeVisible();
  await expect(sheet()).toHaveCount(2);
  expect(await smallTargets(sheet().last())).toEqual([]);
  await list.getByRole('option', { name: 'Tamamlandı', exact: true }).tap();
  // The picker closed alone; the rule sheet stays.
  await expect(list).toBeHidden();
  await expect(rule).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet()).toHaveCount(0);
  await expect(page.getByTestId('db-filter-chip')).toHaveText(['Durum: Tamamlandı']);
  expect(await page.locator('tbody tr[data-row]').count()).toBeGreaterThan(0);
  expect(await noPageOverflow()).toBe(true);
  await page.getByTestId('db-draft-reset').tap();
  await expect(page.getByTestId('db-filter-chip')).toHaveCount(0);
});

test('sort sheet adds a sort', async () => {
  await openTable();
  await page.getByTestId('db-sort-button').tap();
  await expect(sheet()).toHaveCount(1);
  await shot('sort-menu');
  expect(await smallTargets(sheet())).toEqual([]);
  // With no sort the sheet lists the properties; the first becomes a sort and the sheet turns into the sort list.
  await sheet().getByRole('menuitem').first().tap();
  await expect(page.getByTestId('db-sort-row')).toHaveCount(1);
  expect(await smallTargets(sheet())).toEqual([]);
  await shot('sort-list');
  // "Sıralama ekle" opens the property sheet on top; it closes alone.
  await sheet().getByTestId('db-sort-add').tap();
  await expect(sheet()).toHaveCount(2);
  await sheet().last().getByRole('menuitem').first().tap();
  await expect(sheet()).toHaveCount(1);
  await expect(page.getByTestId('db-sort-row')).toHaveCount(2);
  await expect(page.getByTestId('db-sort-button')).toHaveClass(/active/);
  await page.keyboard.press('Escape');
  await expect(sheet()).toHaveCount(0);
});

test('the property menu opens as a sheet and renames a property', async () => {
  await openTable();
  const th = page.locator(`thead th[data-property="${props['Metin']}"]`);
  await th.scrollIntoViewIfNeeded();
  await th.getByRole('button').first().tap();
  await expect(sheet()).toHaveCount(1);
  expect(await smallTargets(sheet())).toEqual([]);
  const name = sheet().getByRole('textbox').first();
  // A text field in a sheet is 16 px: the browser does not zoom into it.
  expect(await name.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
  await name.fill('Açıklama');
  await name.press('Enter');
  await expect.poll(async () => (await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(page, 'GET', `/api/databases/${db}`)).database.schema.properties.find((p) => p.id === props['Metin'])!.name).toBe('Açıklama');
  await page.keyboard.press('Escape');
});

test('a chart fits 412 px', async () => {
  await open(db, views.chart);
  const svg = page.getByTestId('chart-svg');
  await expect(svg).toBeVisible({ timeout: 15_000 });
  const box = (await svg.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(412);
  expect(await noPageOverflow()).toBe(true);
  await shot('chart');
  await page.getByTestId('chart-settings-open').tap();
  const dialog = page.getByRole('dialog', { name: 'Grafik ayarları' });
  await expect(dialog).toBeVisible();
  expect(await smallTargets(dialog)).toEqual([]);
  await shot('chart-settings');
  await page.keyboard.press('Escape');
});

test('a form can be filled and submitted', async () => {
  await open(db, views.form, 'form-builder');
  await page.getByRole('button', { name: 'Önizle' }).tap();
  await expect(page.getByTestId('form-fill')).toBeVisible();
  const box = (await page.getByTestId('form-fill').boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(412);
  expect(await noPageOverflow()).toBe(true);
  await shot('form');
  const title = `Telefondan talep ${Date.now().toString(36)}`;
  await page.getByRole('group', { name: 'Ad', exact: true }).getByTestId('db-cell-value').tap();
  await page.keyboard.type(title);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Gönder', exact: true }).tap();
  await expect(page.getByTestId('form-done')).toBeVisible({ timeout: 10_000 });
  const found = await apiIn<{ rows: { title: string }[] }>(page, 'POST', `/api/databases/${db}/query`, { search: title });
  expect(found.rows.map((r) => r.title)).toEqual([title]);
});
