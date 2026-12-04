import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { rowValues, seedViewsDb, VIEWS_ROWS } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi, networkQuiet } from './helpers';

// Plan 5 Task 13: the calendar view. The owner adds a Takvim view to the views fixture and sees its
// rows on their days (Monday first, then Sunday after Tercihler › hafta başlangıcı), navigates
// months and weeks, drags events to another day and their ends into a range, adds a row with "+",
// opens "+2 daha", dates an undated row by dragging it out of "Tarihsiz", and drives the grid with
// the keyboard. A calendar by an automatic date and a reader who may only view get no handles and
// no "+"; a database without a date property offers "Tarih alanı ekle". Days are of the month the
// spec runs in (the fixture's dates follow the run day too); `day(n)` is that month's n-th day.
// createWatch fails the run on any console error, CSP violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ownerId = '';
let viewsDb = '';
let small = '';
let smallView = '';
let tarih = '';
let ids: Record<string, string> = {};

const pad = (n: number) => String(n).padStart(2, '0');
const NOW = new Date();
const MONTH = `${NOW.getFullYear()}-${pad(NOW.getMonth() + 1)}`;
const day = (n: number) => `${MONTH}-${pad(n)}`;
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const TODAY = localDay(NOW);
const monthTitle = (offset: number) => new Intl.DateTimeFormat('tr-TR', { month: 'long', year: 'numeric' }).format(new Date(NOW.getFullYear(), NOW.getMonth() + offset, 1));

const cell = (page: Page, d: string) => page.locator(`[data-cal-day="${d}"]`);
const bar = (page: Page, rowId: string) => page.locator(`[data-testid="cal-event"][data-row="${rowId}"]`);
const barOn = (page: Page, rowId: string, d: string) => page.locator(`[data-testid="cal-event"][data-row="${rowId}"][data-days~="${d}"]`);
const written = (page: Page, rowId: string) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/pages/${rowId}/properties` && r.ok());
const viewsSaved = (page: Page, db: string) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views` && r.ok());

/** The stored value of `prop` on row `rowId` (by an ids query). */
async function valueOf(rowId: string, db = small, prop = tarih) {
  const r = await apiIn<{ rows: { id: string; values: Record<string, unknown> }[] }>(owner, 'POST', `/api/databases/${db}/query`, { ids: [rowId] });
  return r.rows[0]?.values[prop] ?? null;
}

/** Presses `from` and drags it onto day `to` (the cell's lower part), in steps. */
async function dragTo(page: Page, from: Locator, to: string, edge: 'center' | 'end' = 'center') {
  const box = (await from.boundingBox())!;
  const x = edge === 'end' ? box.x + box.width - 3 : box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const target = (await cell(page, to).boundingBox())!;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 8, y + 2, { steps: 3 });
  await page.mouse.move(target.x + target.width / 2, target.y + target.height - 12, { steps: 12 });
  await page.mouse.up();
}

async function openCalendar(page: Page, db: string, view: string) {
  await page.goto(`/p/${db}?v=${encodeURIComponent(view)}`);
  await expect(page.getByTestId('cal-grid')).toBeVisible({ timeout: 15_000 });
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ownerId = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Takvim Ekibi', access: 'closed' })).teamspace.id;
  viewsDb = (await seedViewsDb(owner, ts)).id;
  await apiIn(owner, 'PUT', `/api/pages/${viewsDb}/share`, { principal: `u:${memberId}`, level: 'view' });

  // A small database for the drags: one event per test day, five on day 22, two undated rows.
  const made = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'teamspace', id: ts },
    title: 'Takvim denemesi',
    properties: [
      { name: 'Tarih', type: 'date' },
      { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }, { name: 'Kapalı', color: 'green' }] } },
      { name: 'Not', type: 'rich_text' },
    ],
  });
  small = made.page.id;
  tarih = made.database.schema.properties.find((p) => p.name === 'Tarih')!.id;
  const at = (n: number) => ({ [tarih]: { start: day(n), end: null, tz: null } });
  const list = [
    { title: 'Taşınacak', values: at(3) },
    { title: 'Uzatılacak', values: { ...at(17), [made.database.schema.properties.find((p) => p.name === 'Not')!.id]: [{ type: 'text', text: 'Takvimin okumadığı not', styles: {} }] } },
    { title: 'Klavye', values: at(8) },
    ...[1, 2, 3, 4, 5].map((i) => ({ title: `Beşli ${i}`, values: at(22) })),
    { title: 'Tarihsiz 1' },
    { title: 'Tarihsiz 2' },
    // The reviewer's probe (P5-R75): 22:30 written in UTC shows 22:30 on its own day to an Istanbul reader.
    { title: 'UTC akşamı', values: { [tarih]: { start: `${day(12)}T22:30`, end: null, tz: 'UTC' } } },
  ];
  const rows = (await apiIn<{ rows: { id: string; title: string }[] }>(owner, 'POST', `/api/databases/${small}/rows`, { rows: list })).rows;
  ids = Object.fromEntries(rows.map((r) => [r.title, r.id]));
  smallView = (await apiIn<{ views: { id: string }[] }>(owner, 'PATCH', `/api/databases/${small}/views`, { ops: [{ op: 'add', view: { type: 'calendar', name: 'Takvim', calendar: { date_property: tarih, mode: 'month', show_weekends: true } } }] })).views.at(-1)!.id;
  await apiIn(owner, 'PUT', `/api/pages/${small}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
});

test.afterAll(async () => {
  // Back to Monday weeks for every later spec.
  await apiIn(owner, 'PATCH', `/api/users/${ownerId}`, { prefs: { week_start: 'monday' } }).catch(() => {});
  await ownerCtx?.close();
  await memberCtx?.close();
});

test.afterEach(() => {
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test("add a Takvim view by Tarih: Dec 2026 shows the fixture's events on their days with a Monday first column", async () => {
  await owner.goto(`/p/${viewsDb}`);
  await expect(owner.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await owner.getByTestId('db-add-view').click();
  const saved = viewsSaved(owner, viewsDb);
  // The new grid first draws the rows the table already holds (a window of the 250) while its own range query
  // is in flight: the day counts are only the fixture's once that query has answered and been drawn.
  const ranged = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${viewsDb}/query` && (r.request().postData() ?? '').includes('"range"') && r.ok());
  await owner.getByRole('dialog', { name: 'Görünüm ekle' }).locator('[data-testid="db-add-view-type"][data-type="calendar"]').click();
  await saved;
  await ranged;
  await expect(owner.getByTestId('cal-grid')).toBeVisible();
  await expect(owner.getByTestId('cal-title')).toHaveText(monthTitle(0));
  await expect(owner.getByRole('columnheader').first()).toHaveText('Pzt');
  // Every day of the grid says how many fixture rows fall on it.
  const perDay = new Map<string, number>();
  for (let i = 0; i < VIEWS_ROWS; i++) perDay.set(rowValues(i).tarih, (perDay.get(rowValues(i).tarih) ?? 0) + 1);
  const grid = owner.getByTestId('cal-day');
  await expect(grid).toHaveCount(42);
  const days = await grid.evaluateAll((els) => els.map((e) => e.getAttribute('data-cal-focus')!));
  // Web-first: drawing the answered rows is a render after the response, so each label is read until it settles.
  for (const [i, d] of days.entries()) await expect(grid.nth(i), d).toHaveAttribute('aria-label', new RegExp(`, ${perDay.get(d) ?? 0} sayfa$`));
  // Today holds fixture rows (the fixture's 28 days hold this week): three bars, the rest under "+n daha".
  const n = perDay.get(TODAY)!;
  expect(n).toBeGreaterThan(3);
  await expect(owner.locator(`[data-testid="cal-event"][data-days~="${TODAY}"]`)).toHaveCount(3);
  await expect(cell(owner, TODAY).getByTestId('cal-more')).toHaveText(`+${n - 3} daha`);
});

test('the owner switches Tercihler › hafta başlangıcı to Sunday and the grid starts on Sunday', async () => {
  await owner.getByTestId('sidebar').getByRole('button', { name: /^Ayarlar(, .+)?$/ }).click();
  const win = owner.getByRole('dialog', { name: 'Ayarlar' });
  await win.getByRole('tab', { name: 'Tercihler' }).click();
  const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/users/${ownerId}` && r.ok());
  await win.getByRole('switch', { name: 'Haftayı pazartesi başlat' }).click();
  await saved;
  await owner.keyboard.press('Escape');
  await expect(win).toBeHidden();
  await expect(owner.getByRole('columnheader').first()).toHaveText('Paz');
  const first = await owner.getByTestId('cal-day').first().getAttribute('data-cal-focus');
  expect(new Date(`${first}T00:00:00Z`).getUTCDay()).toBe(0);
  // Back to Monday.
  await apiIn(owner, 'PATCH', `/api/users/${ownerId}`, { prefs: { week_start: 'monday' } });
  await owner.reload();
  await expect(owner.getByRole('columnheader').first()).toHaveText('Pzt');
});

test('"Bugün" and ‹ › navigate months', async () => {
  await openCalendar(owner, small, smallView);
  await expect(owner.getByTestId('cal-title')).toHaveText(monthTitle(0));
  await owner.getByRole('button', { name: 'Sonraki ay' }).click();
  await expect(owner.getByTestId('cal-title')).toHaveText(monthTitle(1));
  await owner.getByRole('button', { name: 'Önceki ay' }).click();
  await owner.getByRole('button', { name: 'Önceki ay' }).click();
  await expect(owner.getByTestId('cal-title')).toHaveText(monthTitle(-1));
  await owner.getByTestId('cal-today').click();
  await expect(owner.getByTestId('cal-title')).toHaveText(monthTitle(0));
  await expect(owner.locator(`[data-cal-day="${TODAY}"].today`)).toBeVisible();
});

test('drag an event from Dec 3 to Dec 10: the table shows Dec 10 and the member sees it within 2 s', async () => {
  await openCalendar(member, small, smallView);
  await expect(barOn(member, ids['Taşınacak']!, day(3))).toBeVisible();
  await openCalendar(owner, small, smallView);
  const w = written(owner, ids['Taşınacak']!);
  await dragTo(owner, barOn(owner, ids['Taşınacak']!, day(3)), day(10));
  await w;
  await expect(barOn(owner, ids['Taşınacak']!, day(10))).toBeVisible();
  expect(await valueOf(ids['Taşınacak']!)).toEqual({ start: day(10), end: null, tz: null });
  await expect(barOn(member, ids['Taşınacak']!, day(10))).toBeVisible({ timeout: 2_000 });
  // The table view shows the new day.
  await owner.goto(`/p/${small}`);
  const tableRow = owner.getByTestId('db-table').locator('tbody tr[data-row]').filter({ hasText: 'Taşınacak' });
  const tenth = new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'long' }).format(new Date(NOW.getFullYear(), NOW.getMonth(), 10));
  await expect(tableRow).toContainText(tenth);
});

test('drag the end of an event to make a 3-day range', async () => {
  await openCalendar(owner, small, smallView);
  const b = barOn(owner, ids['Uzatılacak']!, day(17));
  await b.hover();
  const w = written(owner, ids['Uzatılacak']!);
  await dragTo(owner, b.getByTestId('cal-handle-end'), day(19));
  await w;
  expect(await valueOf(ids['Uzatılacak']!)).toEqual({ start: day(17), end: day(19), tz: null });
  for (const d of [17, 18, 19]) await expect(barOn(owner, ids['Uzatılacak']!, day(d))).toBeVisible();
});

test('"+" on Dec 15 creates a row dated Dec 15 and opens it', async () => {
  await openCalendar(owner, small, smallView);
  await cell(owner, day(15)).hover();
  const created = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${small}/rows/from-template` && r.ok());
  await cell(owner, day(15)).getByTestId('cal-add').click();
  const row = ((await (await created).json()) as { rows: { id: string }[] }).rows[0]!.id;
  expect(await valueOf(row)).toEqual({ start: day(15), end: null, tz: null });
  // Opened as the view says (a side peek: ?peek=, Task 9 draws it).
  await expect(owner).toHaveURL(new RegExp(`peek=${row}`));
  await expect(barOn(owner, row, day(15))).toBeVisible();
});

test('an event opens in the peek with every property, read from the row, not from the calendar\'s projected rows (Task 9 × M14)', async () => {
  await openCalendar(owner, small, smallView);
  // The calendar's window reads only the date and the colour property: its rows hold no "Not".
  const asked = owner.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${small}/query`);
  await owner.getByRole('button', { name: 'Sonraki ay' }).click();
  expect(JSON.parse((await asked).postData() ?? '{}').properties).toEqual([tarih, expect.any(String)]);
  await owner.getByTestId('cal-today').click();
  await barOn(owner, ids['Uzatılacak']!, day(17)).click();
  await expect(owner).toHaveURL(new RegExp(`peek=${ids['Uzatılacak']}`));
  const peek = owner.getByTestId('peek');
  await expect(peek.getByTestId('row-properties')).toContainText('Takvimin okumadığı not');
  await peek.getByTestId('peek-close').click();
  await expect(peek).toBeHidden();
});

test('a day with 5 events shows 3 and "+2 daha", which lists all 5', async () => {
  await openCalendar(owner, small, smallView);
  await expect(owner.locator(`[data-testid="cal-event"][data-days~="${day(22)}"]`)).toHaveCount(3);
  const more = cell(owner, day(22)).getByTestId('cal-more');
  await expect(more).toHaveText('+2 daha');
  await more.click();
  const list = owner.getByTestId('cal-more-list');
  await expect(list.getByTestId('cal-more-item')).toHaveText(['Beşli 1', 'Beşli 2', 'Beşli 3', 'Beşli 4', 'Beşli 5'].map((t) => new RegExp(t)));
  // Keyboard inside the popover (re-review N6): an extend keeps the event here and focus on it; a
  // move takes it to another day, and focus stays in the popover.
  const first = list.getByTestId('cal-more-item').filter({ hasText: 'Beşli 1' });
  await first.focus();
  const extended = written(owner, ids['Beşli 1']!);
  await owner.keyboard.press('Shift+ArrowRight');
  await extended;
  await expect(list.getByTestId('cal-more-item').filter({ hasText: 'Beşli 1' })).toBeFocused();
  const moved = written(owner, ids['Beşli 1']!);
  await owner.keyboard.press('ControlOrMeta+Shift+ArrowRight');
  await moved;
  expect(await valueOf(ids['Beşli 1']!)).toEqual({ start: day(23), end: day(24), tz: null });
  await expect(list.getByTestId('cal-more-item')).toHaveCount(4);
  await expect(owner.getByRole('dialog', { name: /Beşli|sayfaları/ })).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(list).toBeHidden();
});

test("Tarihsiz lists the fixture's undated rows; dragging one onto Dec 20 dates it", async () => {
  await openCalendar(owner, small, smallView);
  await expect(owner.getByTestId('cal-no-date-toggle')).toHaveAccessibleName('Tarihsiz, 2 sayfa');
  await owner.getByTestId('cal-no-date-toggle').click();
  const panel = owner.getByTestId('cal-no-date-panel');
  await expect(panel.getByTestId('cal-no-date-row')).toHaveText(['Tarihsiz 1', 'Tarihsiz 2']);
  const w = written(owner, ids['Tarihsiz 1']!);
  await dragTo(owner, panel.locator(`[data-row="${ids['Tarihsiz 1']}"]`), day(20));
  await w;
  expect(await valueOf(ids['Tarihsiz 1']!)).toEqual({ start: day(20), end: null, tz: null });
  await expect(barOn(owner, ids['Tarihsiz 1']!, day(20))).toBeVisible();
  await expect(panel.getByTestId('cal-no-date-row')).toHaveText(['Tarihsiz 2']);
  await expect(owner.getByTestId('cal-no-date-toggle')).toHaveAccessibleName('Tarihsiz, 1 sayfa');
});

test('week mode shows the 7 days of the current week', async () => {
  await openCalendar(owner, small, smallView);
  await owner.getByTestId('cal-mode-week').click();
  await expect(owner.getByTestId('cal-day')).toHaveCount(7);
  // The week of today as the test knows it: the page's focused day must be the test's own day (or,
  // run across midnight, the day before or after it), and the week shown is that day's (re-review N6).
  const focus = (await owner.locator('[data-testid="cal-day"][tabindex="0"]').getAttribute('data-cal-focus'))!;
  const near = [-1, 0, 1].map((d) => localDay(new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + d)));
  expect(near).toContain(focus);
  const [fy, fm, fd] = focus.split('-').map(Number) as [number, number, number];
  const shown = new Date(fy, fm - 1, fd);
  const monday = new Date(shown.getFullYear(), shown.getMonth(), shown.getDate() - ((shown.getDay() + 6) % 7));
  const want = Array.from({ length: 7 }, (_, i) => localDay(new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i)));
  expect(await owner.getByTestId('cal-day').evaluateAll((els) => els.map((e) => e.getAttribute('data-cal-focus')))).toEqual(want);
  await expect(owner.getByRole('button', { name: 'Sonraki hafta' })).toBeVisible();
  await owner.getByTestId('cal-mode-month').click();
  await expect(owner.getByTestId('cal-day')).toHaveCount(42);
});

test('keyboard: arrows move the focused day, Shift+Enter creates a row there, Ctrl+Shift+ArrowRight moves a focused event one day', async () => {
  await openCalendar(owner, small, smallView);
  await cell(owner, day(8)).getByTestId('cal-day').click();
  await expect(cell(owner, day(8)).getByTestId('cal-day')).toBeFocused();
  await owner.keyboard.press('ArrowRight');
  await expect(cell(owner, day(9)).getByTestId('cal-day')).toBeFocused();
  await expect(cell(owner, day(9))).toHaveAttribute('aria-selected', 'true');
  await owner.keyboard.press('ArrowDown');
  await expect(cell(owner, day(16)).getByTestId('cal-day')).toBeFocused();
  await owner.keyboard.press('ArrowUp');
  const created = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${small}/rows/from-template` && r.ok());
  await owner.keyboard.press('Shift+Enter');
  const row = ((await (await created).json()) as { rows: { id: string }[] }).rows[0]!.id;
  expect(await valueOf(row)).toEqual({ start: day(9), end: null, tz: null });

  await openCalendar(owner, small, smallView);
  await cell(owner, day(8)).getByTestId('cal-day').click();
  await owner.keyboard.press('Enter');
  await expect(barOn(owner, ids['Klavye']!, day(8))).toBeFocused();
  const w = written(owner, ids['Klavye']!);
  await owner.keyboard.press('ControlOrMeta+Shift+ArrowRight');
  await w;
  expect(await valueOf(ids['Klavye']!)).toEqual({ start: day(9), end: null, tz: null });
  await expect(barOn(owner, ids['Klavye']!, day(9))).toBeFocused();
  // The move is said politely, and the event's name holds its date (review I3).
  await expect(owner.getByTestId('cal-live')).toHaveText(new RegExp(`^Klavye: `));
  await expect(barOn(owner, ids['Klavye']!, day(9))).toHaveAccessibleName(new RegExp(`^Klavye, .*${NOW.getFullYear()}`));
  // Shift+→ extends its end by a day (⌘⌥→ is the browser's next tab on a Mac, review M11; Alt+Shift is Windows' layout switch, P5-R83 M5).
  const ext = written(owner, ids['Klavye']!);
  await owner.keyboard.press('Shift+ArrowRight');
  await ext;
  expect(await valueOf(ids['Klavye']!)).toEqual({ start: day(9), end: day(10), tz: null });
  await owner.keyboard.press('Escape');
  await expect(owner.locator('[data-testid="cal-day"]:focus')).toHaveCount(1);
});

test('a date-time written in UTC shows as written in the table and the calendar (P5-R75)', async () => {
  await openCalendar(owner, small, smallView);
  const b = barOn(owner, ids['UTC akşamı']!, day(12));
  await expect(b).toBeVisible();
  await expect(b).toContainText('22:30');
  await owner.goto(`/p/${small}`);
  const tableRow = owner.getByTestId('db-table').locator('tbody tr[data-row]').filter({ hasText: 'UTC akşamı' });
  const twelfth = new Intl.DateTimeFormat('tr-TR', { day: 'numeric', month: 'long' }).format(new Date(NOW.getFullYear(), NOW.getMonth(), 12));
  await expect(tableRow).toContainText(twelfth);
  await expect(tableRow).toContainText('22:30');
});

test('a calendar by Oluşturulma zamanı has no drag handles and no "+"', async () => {
  const schema = await apiIn<{ schema: { properties: { id: string; name: string }[] } }>(owner, 'PATCH', `/api/databases/${small}/schema`, {
    ops: [{ op: 'add', property: { name: 'Oluşturulma zamanı', type: 'created_time' } }],
  });
  const created = schema.schema.properties.find((p) => p.name === 'Oluşturulma zamanı')!.id;
  const view = (
    await apiIn<{ views: { id: string }[] }>(owner, 'PATCH', `/api/databases/${small}/views`, {
      ops: [{ op: 'add', view: { type: 'calendar', name: 'Oluşturma', calendar: { date_property: created, mode: 'month', show_weekends: true } } }],
    })
  ).views.at(-1)!.id;
  await openCalendar(owner, small, view);
  await expect(owner.getByTestId('cal-automatic')).toHaveText('Bu tarih alanı otomatik; sayfalar sürüklenemez.');
  await expect(owner.locator(`[data-testid="cal-event"][data-days~="${TODAY}"]`).first()).toBeVisible();
  await expect(owner.getByTestId('cal-handle-end')).toHaveCount(0);
  await expect(owner.getByTestId('cal-handle-start')).toHaveCount(0);
  await expect(owner.getByTestId('cal-add')).toHaveCount(0);
});

test('a database without a date property offers "Tarih alanı ekle", which adds one', async () => {
  const ts = (await apiIn<{ teamspaces: { id: string; name: string }[] }>(owner, 'GET', '/api/teamspaces')).teamspaces.find((t) => t.name === 'Takvim Ekibi')!.id;
  const db = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Tarihsiz veritabanı', properties: [] })).page.id;
  await apiIn(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'Bir satır' }] });
  await owner.goto(`/p/${db}`);
  await expect(owner.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await owner.getByTestId('db-add-view').click();
  const added = viewsSaved(owner, db);
  await owner.getByRole('dialog', { name: 'Görünüm ekle' }).locator('[data-testid="db-add-view-type"][data-type="calendar"]').click();
  await added;
  await expect(owner.getByTestId('cal-no-date-property')).toContainText('Takvim için bir tarih alanı seçin.');
  await owner.getByTestId('db-view-settings').click();
  await owner.getByRole('menu', { name: 'Görünüm ayarları' }).getByRole('menuitem', { name: /^Düzen/ }).click();
  const schemaSaved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/schema` && r.ok());
  const viewSaved = viewsSaved(owner, db);
  await owner.getByRole('menu', { name: 'Düzen' }).getByRole('menuitem', { name: 'Tarih alanı ekle' }).click();
  await schemaSaved;
  await viewSaved;
  await expect(owner.getByTestId('cal-grid')).toBeVisible();
  const read = await apiIn<{ database: { schema: { properties: { id: string; name: string; type: string }[] }; views: { type: string; calendar: { date_property: string | null } }[] } }>(owner, 'GET', `/api/databases/${db}`);
  const date = read.database.schema.properties.find((p) => p.type === 'date')!;
  expect(date.name).toBe('Tarih');
  expect(read.database.views.find((v) => v.type === 'calendar')!.calendar.date_property).toBe(date.id);
});

test('a viewer sees events without handles', async () => {
  const views = (await apiIn<{ database: { views: { id: string; type: string }[] } }>(owner, 'GET', `/api/databases/${viewsDb}`)).database.views;
  await openCalendar(member, viewsDb, views.find((v) => v.type === 'calendar')!.id);
  await expect(member.locator(`[data-testid="cal-event"][data-days~="${TODAY}"]`)).toHaveCount(3);
  await expect(member.getByTestId('cal-handle-end')).toHaveCount(0);
  await expect(member.getByTestId('cal-add')).toHaveCount(0);
  // A press opens the row (no drag starts).
  await member.locator(`[data-testid="cal-event"][data-days~="${TODAY}"]`).first().click();
  await expect(member).toHaveURL(/peek=/);
});

test('navigating to the next month is one query request', async () => {
  await openCalendar(owner, small, smallView);
  await owner.waitForLoadState('networkidle');
  const queries: string[] = [];
  const count = (r: import('@playwright/test').Request) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${small}/query`) queries.push(r.postData() ?? '');
  };
  owner.on('request', count);
  const answered = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${small}/query` && r.ok());
  await owner.getByRole('button', { name: 'Sonraki ay' }).click();
  await answered;
  // A second query would have been sent by now (review M9: a quiet network, not a fixed sleep).
  await networkQuiet(owner);
  owner.off('request', count);
  expect(queries).toHaveLength(1);
  expect(JSON.parse(queries[0]!)).toMatchObject({ range: { property: tarih }, page_size: 500 });
});
