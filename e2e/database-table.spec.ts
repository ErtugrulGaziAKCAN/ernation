import { expect, test, type BrowserContext, type Locator, type Page, type Request } from '@playwright/test';
import { rowValues, seedViewsDb, VIEWS_ROWS } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, seedLargeDatabase, signInViaUi, networkQuiet } from './helpers';

// Plan 5 Task 5: the full table. "Büyük tablo" (3,000 rows) keeps at most 80 rows in the DOM while
// it scrolls (F4), ⌘/Ctrl+↓ reaches its last row reading one page; the keyboard grid (F20); a
// locked row stays read-only; column widths, freezing and wrap; the calculation row from the
// server; groups; dragging a row; sub-items; a member's edit costs the owner's page at most 3
// queries with 3,000 rows loaded (F4). The measurements (first painted row, long tasks while
// scrolling, queries per notice) are printed, not gated (spec §12). createWatch fails the run on
// any console error, Content-Security-Policy violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let big = '';
let db = '';
let props: Record<string, string> = {};
let ts = '';

const table = (page: Page) => page.getByTestId('db-table');
const dataRows = (page: Page) => table(page).locator('tbody tr[data-row]');
const rowTitled = (page: Page, title: string) => table(page).locator('tbody tr[data-row]').filter({ has: page.locator(`th[data-property="title"] [data-testid="db-cell-value"]`, { hasText: new RegExp(`^${title}$`) }) });
const cellOf = (page: Page, title: string, prop: string) => rowTitled(page, title).locator(`[data-property="${prop}"] [data-testid="db-cell-value"]`);
const isQuery = (dbId: string) => (r: Request) => r.method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${dbId}/query`;
const queried = (page: Page, dbId: string) => page.waitForResponse((r) => isQuery(dbId)(r.request()) && r.ok());
const viewsSaved = (page: Page, dbId: string) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${dbId}/views` && r.ok());
/** The page has run its idle callbacks: every request the last step started has been sent. */
const settled = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestIdleCallback(() => done(), { timeout: 2000 })));
const firstView = async (dbId: string) => (await apiIn<{ database: { views: { id: string; widths: Record<string, number> }[] } }>(owner, 'GET', `/api/databases/${dbId}`)).database.views[0]!;
const patchView = (dbId: string, id: string, patch: Record<string, unknown>) => apiIn(owner, 'PATCH', `/api/databases/${dbId}/views`, { ops: [{ op: 'update', id, patch }] });

async function openDb(page: Page, dbId: string) {
  await page.goto(`/p/${dbId}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(dataRows(page).first()).toBeVisible({ timeout: 15_000 });
}
/** Scrolls the page's scroller by `dy` px. */
const scrollBy = (page: Page, dy: number) => page.getByTestId('page-view').evaluate((el, d) => el.scrollBy(0, d), dy);
/** Drags a row's handle onto `target`, `y` px into it, with the pointer moving in steps (HTML5 drag needs the moves). */
async function dragRow(page: Page, handle: Locator, target: Locator, y: number) {
  const from = (await handle.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 30, from.y + 4, { steps: 5 });
  const to = (await target.boundingBox())!;
  await page.mouse.move(to.x + 120, to.y + y, { steps: 10 });
  await page.mouse.up();
}
const scrollTo = (page: Page, y: number) => page.getByTestId('page-view').evaluate((el, v) => (el.scrollTop = v), y);

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Tablo Ekibi', access: 'open' })).teamspace.id;
  big = await seedLargeDatabase(owner, { kind: 'teamspace', id: ts }, 3000);
  db = (await seedViewsDb(owner, ts)).id;
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  for (const id of [big, db]) await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  const schema = await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'GET', `/api/databases/${db}`);
  props = Object.fromEntries(schema.database.schema.properties.map((p) => [p.name, p.id]));
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('Büyük tablo: the DOM holds at most 80 rows while scrolling to row 3,000; Cmd+ArrowDown reaches "Satır 3000" with at most 2 query requests', async () => {
  test.setTimeout(180_000);
  // Measured: from navigation to the first painted row.
  const t0 = Date.now();
  await openDb(owner, big);
  const firstRow = Date.now() - t0;
  // ⌘/Ctrl+↓ from the first row's title: the last page alone (F4), then its last row has focus.
  const asked: string[] = [];
  const count = (r: Request) => void (isQuery(big)(r) && asked.push(r.url()));
  owner.on('request', count);
  await cellOf(owner, 'Satır 1', 'title').focus();
  await owner.keyboard.press('ControlOrMeta+ArrowDown');
  await expect(cellOf(owner, 'Satır 3000', 'title')).toBeFocused({ timeout: 15_000 });
  await settled(owner);
  owner.off('request', count);
  expect(asked.length).toBeLessThanOrEqual(2);
  expect(await dataRows(owner).count()).toBeLessThanOrEqual(80);
  // ⌘/Ctrl+↑ goes back to the first row.
  await owner.keyboard.press('ControlOrMeta+ArrowUp');
  await expect(cellOf(owner, 'Satır 1', 'title')).toBeFocused();

  // Scrolling from the top to the end on a fresh load: never more than 80 rows drawn.
  await openDb(owner, big);
  await owner.evaluate(() => {
    const w = window as unknown as { longTasks: number };
    w.longTasks = 0;
    new PerformanceObserver((list) => (w.longTasks += list.getEntries().length)).observe({ type: 'longtask', buffered: false });
  });
  const height = await owner.getByTestId('page-view').evaluate((el) => el.scrollHeight);
  let most = 0;
  for (let step = 1; step <= 20; step++) {
    await scrollTo(owner, (height * step) / 20);
    await owner.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    most = Math.max(most, await dataRows(owner).count());
    expect(await dataRows(owner).count()).toBeLessThanOrEqual(80);
  }
  await expect(rowTitled(owner, 'Satır 3000')).toBeVisible({ timeout: 15_000 });
  expect(await dataRows(owner).count()).toBeLessThanOrEqual(80);
  const longTasks = await owner.evaluate(() => (window as unknown as { longTasks: number }).longTasks);
  console.log(`[measure] Büyük tablo: first painted row ${firstRow} ms; ${longTasks} long tasks (> 50 ms) during the 3,000-row scroll; at most ${most} rows drawn`);
});

test('Büyük tablo: the scrollbar dragged to the middle reads that window in one query, not every page before it (P5-R83)', async () => {
  test.setTimeout(120_000);
  await openDb(owner, big);
  await settled(owner);
  const asked: string[] = [];
  const count = (r: Request) => void (isQuery(big)(r) && asked.push(r.url()));
  owner.on('request', count);
  // The table spans its 3,000 rows (33 px each) before the scrollbar is dragged.
  await expect.poll(() => owner.getByTestId('page-view').evaluate((el) => el.scrollHeight)).toBeGreaterThan(90_000);
  // Straight to the middle of 3,000 rows, as a dragged scrollbar does.
  await owner.getByTestId('page-view').evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  const placeholdersInView = () =>
    owner.evaluate(() => {
      const view = document.querySelector('[data-testid="page-view"]')!.getBoundingClientRect();
      return [...document.querySelectorAll('[data-testid="db-table"] tbody tr.db-placeholder')].filter((tr) => {
        const b = tr.getBoundingClientRect();
        return b.bottom > view.top && b.top < view.bottom;
      }).length;
    });
  // The rows drawn are those of the middle, and none in view is a placeholder.
  const firstDrawn = async () => Number((await dataRows(owner).first().locator('th[data-property="title"] [data-testid="db-cell-value"]').innerText()).replace('Satır ', ''));
  await expect.poll(firstDrawn, { timeout: 15_000 }).toBeGreaterThan(1300);
  expect(await firstDrawn()).toBeLessThan(1700);
  await expect.poll(placeholdersInView, { timeout: 15_000 }).toBe(0);
  await networkQuiet(owner);
  owner.off('request', count);
  // Before: the pages from the first one up to row 1,500 one after another (about 15 here, 50 on 10,000 rows).
  console.log(`[measure] Büyük tablo: jump to the middle cost ${asked.length} query request(s)`);
  expect(asked.length).toBe(1);
});

test('Büyük tablo: ⌘↓, ⌘↑, then scrolling down fills the gap in order, every page within the cap, no error (round 4 C1)', async () => {
  test.setTimeout(180_000);
  await openDb(owner, big);
  const asked: { size: number; status: number }[] = [];
  const onResponse = (r: import('@playwright/test').Response) => {
    if (!isQuery(big)(r.request())) return;
    const body = r.request().postDataJSON() as { page_size?: number; ids?: string[] };
    if (!body.ids) asked.push({ size: body.page_size ?? 100, status: r.status() });
  };
  owner.on('response', onResponse);
  await cellOf(owner, 'Satır 1', 'title').focus();
  await owner.keyboard.press('ControlOrMeta+ArrowDown');
  await expect(cellOf(owner, 'Satır 3000', 'title')).toBeFocused({ timeout: 15_000 });
  await owner.keyboard.press('ControlOrMeta+ArrowUp');
  await expect(cellOf(owner, 'Satır 1', 'title')).toBeFocused();
  // Down from the head into the gap the jump to the end left: each screen fills, page by page.
  // One read of the drawn table: the rows and placeholders in view and the numbers of every row drawn.
  // Setting scrollTop redraws nothing at once: until the scroll event's frame, the window drawn is
  // still the one before the scroll, wholly above the view after a 2,500 px step. Its rows (drawn, out
  // of view) and the lack of placeholders in view must not count as the new screen filled, and the
  // numbers checked are those of the read that saw it filled, not of a later one.
  const snapshot = () =>
    owner.evaluate(() => {
      const view = document.querySelector('[data-testid="page-view"]')!.getBoundingClientRect();
      const inView = (tr: Element) => {
        const b = tr.getBoundingClientRect();
        return b.bottom > view.top && b.top < view.bottom;
      };
      const body = document.querySelector('[data-testid="db-table"] tbody')!;
      const rows = [...body.querySelectorAll('tr[data-row]')];
      return {
        placeholdersInView: [...body.querySelectorAll('tr.db-placeholder')].filter(inView).length,
        rowsInView: rows.filter(inView).length,
        numbers: rows.map((tr) => Number((tr.querySelector('th[data-property="title"] [data-testid="db-cell-value"]') as HTMLElement).innerText.replace('Satır ', ''))),
      };
    });
  for (let y = 2500; y <= 25_000; y += 2500) {
    await owner.getByTestId('page-view').evaluate((el, v) => (el.scrollTop = v), y);
    // The window has redrawn at the new position and its pages have loaded: rows in view, no placeholder in view.
    let shown: number[] = [];
    await expect
      .poll(
        async () => {
          const s = await snapshot();
          shown = s.numbers;
          return s.placeholdersInView === 0 && s.rowsInView > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    // The rows drawn (that same read) follow each other, in order.
    expect(shown.length).toBeGreaterThan(0);
    expect(shown).toEqual(shown.map((_, i) => shown[0]! + i));
  }
  await networkQuiet(owner);
  owner.off('response', onResponse);
  // Every page asked within the server's cap, and none refused; no error toast.
  expect(asked.every((a) => a.size <= 100)).toBe(true);
  expect(asked.filter((a) => a.status >= 400)).toEqual([]);
  await expect(owner.locator('.toast')).toHaveCount(0);
});

test('typing fast in search on Büyük tablo shows only the last query’s rows', async () => {
  await openDb(owner, big);
  await owner.getByTestId('db-search-open').click();
  const box = owner.getByTestId('db-search');
  await box.pressSequentially('Satır 12', { delay: 15 });
  // "Satır 12", "Satır 120"–"129", "Satır 1200"–"1299": 111 rows; every row drawn matches.
  await expect(owner.getByTestId('db-search-count')).toHaveText('111 satır', { timeout: 10_000 });
  const titles = await dataRows(owner).locator('th[data-property="title"] [data-testid="db-cell-value"]').allInnerTexts();
  expect(titles.length).toBeGreaterThan(0);
  for (const t of titles) expect(t.trim()).toMatch(/^Satır 12\d*$/);
  await box.press('Escape');
});

test('arrow keys, Enter to edit, Tab, Esc across 3 cells', async () => {
  await openDb(owner, db);
  const first = rowValues(0).title;
  const title = cellOf(owner, first, 'title');
  await title.focus();
  // → the title's "Aç", → its row menu "⋯" (re-review N5), → Durum, → Etiketler; ← back to Durum.
  await owner.keyboard.press('ArrowRight');
  await expect(rowTitled(owner, first).getByTestId('db-open-row')).toBeFocused();
  await owner.keyboard.press('ArrowRight');
  await expect(rowTitled(owner, first).getByTestId('db-row-menu')).toBeFocused();
  await owner.keyboard.press('ArrowRight');
  await expect(cellOf(owner, first, props.Durum!)).toBeFocused();
  await owner.keyboard.press('ArrowDown');
  await expect(cellOf(owner, rowValues(1).title, props.Durum!)).toBeFocused();
  await owner.keyboard.press('ArrowUp');
  // Tab: the next cell (Etiketler); Shift+Tab back.
  await owner.keyboard.press('Tab');
  await expect(cellOf(owner, first, props.Etiketler!)).toBeFocused();
  await owner.keyboard.press('Shift+Tab');
  await expect(cellOf(owner, first, props.Durum!)).toBeFocused();
  // Tab to Sayı, Enter edits it, Esc leaves the field and the cell keeps the focus; Esc again leaves the cell.
  await owner.keyboard.press('Tab');
  await owner.keyboard.press('Tab');
  await expect(cellOf(owner, first, props['Sayı']!)).toBeFocused();
  await owner.keyboard.press('Enter');
  const input = table(owner).getByTestId('db-cell-input');
  await expect(input).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(input).toHaveCount(0);
  await expect(cellOf(owner, first, props['Sayı']!)).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(cellOf(owner, first, props['Sayı']!)).not.toBeFocused();
  // Typing a digit replaces the value: Enter saves it.
  await cellOf(owner, first, props['Sayı']!).focus();
  const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/properties`) && r.ok());
  await owner.keyboard.press('7');
  await expect(input).toHaveValue('7');
  await owner.keyboard.press('Enter');
  await saved;
  await expect(cellOf(owner, first, props['Sayı']!)).toHaveText('7');
  // ⌘/Ctrl+V pastes into the selected cell through its own parsing (Notion).
  await owner.evaluate(() => navigator.clipboard.writeText('42'));
  await cellOf(owner, first, props['Sayı']!).focus();
  const pasted = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes(`/properties`) && r.ok());
  await owner.keyboard.press('ControlOrMeta+V');
  await pasted;
  await expect(cellOf(owner, first, props['Sayı']!)).toHaveText('42');
  // Back as it was.
  await apiIn(owner, 'PATCH', `/api/pages/${await rowTitled(owner, first).getAttribute('data-row')}/properties`, { values: { [props['Sayı']!]: 0 } });
});

test('Space on a title opens the side peek; Space on a Durum cell opens its picker', async () => {
  await openDb(owner, db);
  const first = rowValues(0).title;
  const rowId = (await rowTitled(owner, first).getAttribute('data-row'))!;
  await cellOf(owner, first, 'title').focus();
  await owner.keyboard.press(' ');
  // The view opens rows in the side peek (its default): the address names the row (Task 9 draws the peek).
  await expect.poll(() => new URL(owner.url()).searchParams.get('peek')).toBe(rowId);
  await expect(table(owner).getByTestId('db-cell-input')).toHaveCount(0);
  await cellOf(owner, first, props.Durum!).focus();
  await owner.keyboard.press(' ');
  await expect(owner.getByRole('listbox', { name: 'Durum' })).toBeVisible();
  await owner.keyboard.press('Escape');
});

test('a locked row’s cells stay read-only', async () => {
  const title = rowValues(2).title;
  await openDb(member, db);
  const rowId = (await rowTitled(member, title).getAttribute('data-row'))!;
  await apiIn(owner, 'PATCH', `/api/pages/${rowId}`, { locked: true });
  await member.reload();
  await expect(dataRows(member).first()).toBeVisible({ timeout: 15_000 });
  await expect(rowTitled(member, title).locator('.db-cell-button')).toHaveCount(0);
  await expect(rowTitled(member, rowValues(3).title).locator('.db-cell-button').first()).toBeVisible();
  // No handle to drag it either: the handle there only opens its menu, where a locked row can be
  // copied (edit_content on the database) but not deleted (that needs full on it; P5-R83 I3).
  const handle = rowTitled(member, title).getByTestId('db-row-handle');
  await expect(handle).toHaveAttribute('draggable', 'false');
  await rowTitled(member, title).hover();
  await handle.click();
  await expect(member.getByRole('menu', { name: `${title}: satır işlemleri` }).getByRole('menuitem')).toHaveText(['Çoğalt']);
  await member.keyboard.press('Escape');
  await apiIn(owner, 'PATCH', `/api/pages/${rowId}`, { locked: false });
});

test('resize Sayı to 200 px; reload keeps it; the member sees 200 px', async () => {
  const view = await firstView(db);
  // Start narrower than the default, so the drag to 200 px is a change that is saved.
  await patchView(db, view.id, { widths: { [props['Sayı']!]: 120 } });
  await openDb(owner, db);
  const th = table(owner).locator(`thead th[data-property="${props['Sayı']}"]`);
  await expect.poll(async () => Math.round((await th.boundingBox())!.width)).toBe(120);
  const handle = th.getByTestId('db-col-resize');
  const box = (await handle.boundingBox())!;
  const saved = viewsSaved(owner, db);
  await owner.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await owner.mouse.down();
  await owner.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 4 });
  await owner.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 4 });
  await owner.mouse.up();
  await saved;
  expect((await firstView(db)).widths[props['Sayı']!]).toBe(200);
  await owner.reload();
  await expect.poll(async () => Math.round((await th.boundingBox())!.width)).toBe(200);
  await openDb(member, db);
  const theirs = table(member).locator(`thead th[data-property="${props['Sayı']}"]`);
  await expect.poll(async () => Math.round((await theirs.boundingBox())!.width)).toBe(200);
  // The member (edit_content) gets no resize handle.
  await expect(theirs.getByTestId('db-col-resize')).toHaveCount(0);
});

test('freeze 2 columns: they stay while scrolling right', async () => {
  await openDb(owner, db);
  // The second column's menu: "Sütunları buraya kadar dondur".
  const second = table(owner).locator('thead th[data-property]').nth(1);
  const secondId = (await second.getAttribute('data-property'))!;
  await second.getByTestId('db-prop-header').click();
  const saved = viewsSaved(owner, db);
  await owner.getByRole('button', { name: 'Sütunları buraya kadar dondur' }).click();
  await saved;
  await expect(second).toHaveClass(/db-frozen/);
  const before = (await second.boundingBox())!.x;
  const third = table(owner).locator('thead th[data-property]').nth(2);
  const thirdBefore = (await third.boundingBox())!.x;
  await table(owner).evaluate((el) => (el.scrollLeft = 400));
  await expect.poll(async () => Math.round((await third.boundingBox())!.x)).toBeLessThan(Math.round(thirdBefore) - 100);
  expect(Math.round((await second.boundingBox())!.x)).toBe(Math.round(before));
  expect(secondId).not.toBe('title');
  // Back to the default (the title frozen).
  await patchView(db, (await firstView(db)).id, { table: { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'nested' } });
});

test('a column\u2019s menu hides it in the view and wraps it (Notion\u2019s column menu)', async () => {
  await openDb(owner, db);
  const header = (id: string) => table(owner).locator(`thead th[data-property="${id}"]`);
  // "Sütunu kaydır": the Metin column wraps while the table's wrap stays off.
  await header(props.Metin!).getByTestId('db-prop-header').click();
  let saved = viewsSaved(owner, db);
  await owner.getByTestId('db-wrap-column').click();
  await saved;
  await expect(table(owner).locator('table.nowrap')).toBeVisible();
  expect((await firstView(db)) as unknown as { table: { wrapped: string[] } }).toMatchObject({ table: { wrapped: [props.Metin] } });
  await expect(table(owner).locator(`tbody td.wraps[data-property="${props.Metin}"]`).first()).toBeVisible();
  // "Görünümde gizle": the column leaves the view (Özellikler lists it as hidden).
  await header(props.Tarih!).getByTestId('db-prop-header').click();
  saved = viewsSaved(owner, db);
  await owner.getByTestId('db-hide-column').click();
  await saved;
  await expect(header(props.Tarih!)).toHaveCount(0);
  await patchView(db, (await firstView(db)).id, { hidden: [], table: { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'nested', wrapped: [] } });
});

test('wrap on shows a long Metin on several lines', async () => {
  const first = rowValues(0).title;
  const rowId = (await apiIn<{ rows: { id: string; title: string }[] }>(owner, 'POST', `/api/databases/${db}/query`, { search: first, page_size: 5 })).rows.find((r) => r.title === first)!.id;
  const long = 'Uzun bir açıklama: bu metin bir sütuna sığmayacak kadar uzun, sarılınca birkaç satıra yayılır ve satırın yüksekliği artar.';
  await apiIn(owner, 'PATCH', `/api/pages/${rowId}/properties`, { values: { [props.Metin!]: [{ type: 'text', text: long, styles: {} }] } });
  await openDb(owner, db);
  const cell = rowTitled(owner, first).locator(`[data-property="${props.Metin}"]`);
  const oneLine = (await cell.boundingBox())!.height;
  expect(oneLine).toBeLessThan(40);
  await owner.getByTestId('db-view-settings').click();
  await owner.getByRole('menuitem', { name: /^Düzen/ }).click();
  const saved = viewsSaved(owner, db);
  await owner.getByRole('menuitemcheckbox', { name: 'Bütün sütunları kaydır' }).click();
  await saved;
  await owner.keyboard.press('Escape');
  await expect.poll(async () => (await cell.boundingBox())!.height).toBeGreaterThan(60);
  await patchView(db, (await firstView(db)).id, { table: { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'nested' } });
});

test('sum under Sayı equals the sum of all 250 rows, not the loaded ones', async () => {
  await openDb(owner, db);
  // 100 rows are loaded; the sum is the server's over all 250 (0 + 1 + … + 249).
  const expected = Array.from({ length: VIEWS_ROWS }, (_, i) => rowValues(i).sayi).reduce((a, b) => a + b, 0);
  const calc = table(owner).locator(`[data-testid="db-calcs"] td[data-property="${props['Sayı']}"]`);
  await calc.hover();
  await calc.getByTestId('db-calc').click();
  const menu = owner.getByRole('menu', { name: '“Sayı” sütununu hesapla' });
  const saved = viewsSaved(owner, db);
  await menu.getByRole('menuitemradio', { name: 'Toplam' }).click();
  await saved;
  await expect(calc.getByTestId('db-calc-value')).toHaveText(String(expected), { timeout: 10_000 });
  expect(await dataRows(owner).count()).toBeLessThan(VIEWS_ROWS);
  // The member sees it too.
  await openDb(member, db);
  await expect(table(member).locator(`[data-testid="db-calcs"] td[data-property="${props['Sayı']}"] [data-testid="db-calc-value"]`)).toHaveText(String(expected));
  await patchView(db, (await firstView(db)).id, { calculations: {} });
});

test('group by Durum, collapse one group, add a row inside "Sürüyor"', async () => {
  const view = await firstView(db);
  await patchView(db, view.id, { group_by: { property: props.Durum } });
  await openDb(owner, db);
  // The groups in the server's order (status options by status group); the first one drawn on top.
  const keys = (await apiIn<{ groups: { key: string }[] }>(owner, 'POST', `/api/databases/${db}/query`, { view_id: view.id, page_size: 1 })).groups.map((g) => g.key);
  expect(keys).toEqual(['bsl', 'sry', 'eng', 'tmm']);
  const groups = table(owner).getByTestId('db-tgroup');
  await expect(groups.first().getByTestId('db-tgroup-name')).toHaveText('Başlanmadı');
  // Collapse "Başlanmadı": its rows go, "Sürüyor" comes up; the state stays over a reload.
  const basla = table(owner).locator('[data-testid="db-tgroup"][data-group="bsl"]');
  await expect(basla.getByTestId('db-tgroup-count')).toHaveText(`${Math.ceil(VIEWS_ROWS / 4)} satır`);
  await basla.getByTestId('db-tgroup-toggle').click();
  await expect(basla.getByTestId('db-tgroup-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(rowTitled(owner, rowValues(0).title)).toHaveCount(0);
  await expect(groups.nth(1).getByTestId('db-tgroup-name')).toHaveText('Sürüyor');
  await owner.reload();
  await expect(table(owner).locator('[data-testid="db-tgroup"][data-group="bsl"] [data-testid="db-tgroup-toggle"]')).toHaveAttribute('aria-expanded', 'false', { timeout: 15_000 });
  // "Yeni" in "Sürüyor": its row has the group's value. Its end is drawn once the window reaches it.
  const add = table(owner).locator('[data-testid="db-tgroup-add-row"][data-group="sry"]');
  const created = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/rows/from-template` && r.ok());
  await expect(async () => {
    await scrollBy(owner, 600);
    await expect(add).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await add.click();
  const answer = (await (await created).json()) as { rows: { id: string; values: Record<string, unknown> }[] };
  expect(answer.rows[0]!.values[props.Durum!]).toBe('sry');
  await owner.keyboard.press('Escape');
  await apiIn(owner, 'DELETE', `/api/pages/${answer.rows[0]!.id}`);
  await patchView(db, view.id, { group_by: null });
  await owner.evaluate(() => {
    for (const k of Object.keys(localStorage)) if (k.startsWith('ern:table-collapsed:')) localStorage.removeItem(k);
  });
});

test('drag a row above another; reload keeps the order', async () => {
  await openDb(owner, db);
  const a = rowValues(0).title;
  const c = rowValues(2).title;
  const titles = () => dataRows(owner).locator('th[data-property="title"] [data-testid="db-cell-value"]').allInnerTexts();
  expect((await titles()).slice(0, 3)).toEqual([a, rowValues(1).title, c]);
  // Drag the third row by its handle onto the first row's upper half: it goes first.
  await rowTitled(owner, c).hover();
  const handle = rowTitled(owner, c).getByTestId('db-row-handle');
  const moved = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/rows/move` && r.ok());
  await dragRow(owner, handle, rowTitled(owner, a), 4);
  await moved;
  await expect.poll(async () => (await titles()).slice(0, 3)).toEqual([c, a, rowValues(1).title]);
  await owner.reload();
  await expect(dataRows(owner).first()).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await titles()).slice(0, 3)).toEqual([c, a, rowValues(1).title]);
  // A sorted view refuses with a toast.
  const view = await firstView(db);
  await patchView(db, view.id, { sorts: [{ property: props['Sayı'], direction: 'descending' }] });
  await owner.reload();
  await expect(dataRows(owner).first()).toBeVisible({ timeout: 15_000 });
  const top = (await titles())[0]!;
  await rowTitled(owner, top).hover();
  await dragRow(owner, rowTitled(owner, top).getByTestId('db-row-handle'), rowTitled(owner, (await titles())[2]!), 30);
  await expect(owner.getByText('Sıralama açıkken satırlar elle taşınamaz.')).toBeVisible();
  await patchView(db, view.id, { sorts: [] });
});

test('sub-items nest under their parent', async () => {
  const sub = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Alt öğeli tablo', properties: [] })).page.id;
  await apiIn(owner, 'PATCH', `/api/databases/${sub}/schema`, { ops: [{ op: 'sub_items', on: true }] });
  const schema = await apiIn<{ database: { schema: { sub_items: { parent: string } } } }>(owner, 'GET', `/api/databases/${sub}`);
  const parentProp = schema.database.schema.sub_items.parent;
  const [parent] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${sub}/rows`, { rows: [{ title: 'Üst görev' }] })).rows;
  await apiIn(owner, 'POST', `/api/databases/${sub}/rows`, { rows: [{ title: 'Alt görev', values: { [parentProp]: [parent!.id] } }, { title: 'Başka görev' }] });
  await openDb(owner, sub);
  // Nested (the default): the sub-item hides under its parent until the triangle opens it.
  await expect(rowTitled(owner, 'Alt görev')).toHaveCount(0);
  const toggle = rowTitled(owner, 'Üst görev').getByTestId('db-subitem-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(rowTitled(owner, 'Alt görev')).toBeVisible();
  const indent = await rowTitled(owner, 'Alt görev').locator('.db-title-cell').evaluate((el) => getComputedStyle(el).paddingLeft);
  expect(indent).toBe('24px');
  const order = await dataRows(owner).locator('th[data-property="title"] [data-testid="db-cell-value"]').allInnerTexts();
  expect(order.indexOf('Alt görev')).toBe(order.indexOf('Üst görev') + 1);
  // "Düz": every row at the top level.
  const view = await firstView(sub);
  await patchView(sub, view.id, { table: { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'flattened' } });
  await owner.reload();
  await expect(rowTitled(owner, 'Alt görev')).toBeVisible({ timeout: 15_000 });
  await expect(owner.getByTestId('db-subitem-toggle')).toHaveCount(0);
});

test('with 3,000 rows loaded, a cell edit by the member costs the owner’s page at most 3 query requests', async () => {
  test.setTimeout(240_000);
  await openDb(owner, big);
  // Scroll the whole table down a page at a time until all 3,000 rows are loaded.
  const loaded = () => owner.evaluate(() => document.querySelectorAll('[data-testid="db-table"] tbody tr.db-placeholder').length);
  await expect(async () => {
    await scrollBy(owner, 2500);
    await owner.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
    const height = await owner.getByTestId('page-view').evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    expect(height).toBeLessThan(10);
  }).toPass({ timeout: 200_000, intervals: [200] });
  // Nothing unloaded is left: the last rows and no placeholders near them.
  await expect(rowTitled(owner, 'Satır 3000')).toBeVisible({ timeout: 15_000 });
  await expect.poll(loaded).toBe(0);
  // Then back up the list to fill what a jump to the end skipped.
  for (let y = await owner.getByTestId('page-view').evaluate((el) => el.scrollTop); y > 0; y -= 2500) {
    await scrollTo(owner, y);
    await expect.poll(loaded, { timeout: 15_000 }).toBe(0);
  }
  // The window in the middle of the list: a notice reads the first page and the rows near it.
  await owner.getByTestId('page-view').evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await expect.poll(loaded, { timeout: 15_000 }).toBe(0);
  await settled(owner);
  // The member edits row "Satır 5"; the owner's page reads within F4's bound.
  const asked: { ids: number }[] = [];
  const count = (r: Request) => {
    if (!isQuery(big)(r)) return;
    const body = r.postDataJSON() as { ids?: string[] };
    asked.push({ ids: body.ids?.length ?? 0 });
  };
  owner.on('request', count);
  const notice = queried(owner, big);
  const rowId = (await apiIn<{ rows: { id: string; title: string }[] }>(member, 'POST', `/api/databases/${big}/query`, { search: 'Satır 5', page_size: 1 })).rows[0]!.id;
  const sayi = (await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(member, 'GET', `/api/databases/${big}`)).database.schema.properties.find((p) => p.name === 'Sayı')!.id;
  await apiIn(member, 'PATCH', `/api/pages/${rowId}/properties`, { values: { [sayi]: 5555 } });
  await notice;
  // The rows near the window follow the first page in one `ids` read.
  await expect.poll(() => asked.length).toBeGreaterThanOrEqual(2);
  await settled(owner);
  await settled(owner);
  owner.off('request', count);
  const rowsRead = asked.reduce((n, a) => n + (a.ids || 100), 0);
  console.log(`[measure] Büyük tablo, 3,000 rows loaded: ${asked.length} query requests for one notice (${rowsRead} rows at most)`);
  expect(asked.length).toBeLessThanOrEqual(3);
  expect(rowsRead).toBeLessThanOrEqual(300);

  // At the end of the list, a teammate's new row: the notice reads the first page, the rows near the
  // window and the last page by offset, never every stale row (F4; review I1).
  await owner.getByTestId('page-view').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(rowTitled(owner, 'Satır 3000')).toBeVisible();
  await settled(owner);
  const atEnd: { ids: number; size: number }[] = [];
  const countEnd = (r: Request) => {
    if (!isQuery(big)(r)) return;
    const body = r.postDataJSON() as { ids?: string[]; page_size?: number };
    atEnd.push({ ids: body.ids?.length ?? 0, size: body.page_size ?? 100 });
  };
  owner.on('request', countEnd);
  await apiIn(member, 'POST', `/api/databases/${big}/rows`, { rows: [{ title: 'Satır 3001' }] });
  await expect(rowTitled(owner, 'Satır 3001')).toBeVisible({ timeout: 15_000 });
  await settled(owner);
  await settled(owner);
  owner.off('request', countEnd);
  const endRows = atEnd.reduce((n, a) => n + (a.ids || a.size), 0);
  console.log(`[measure] Büyük tablo, a new row at the end: ${atEnd.length} query requests for one notice (${endRows} rows at most)`);
  expect(atEnd.length).toBeLessThanOrEqual(3);
  expect(endRows).toBeLessThanOrEqual(300);
});
