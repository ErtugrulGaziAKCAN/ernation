import { expect, test, type BrowserContext, type Locator, type Page, type Request, type Route } from '@playwright/test';
import { rowValues, seedViewsDb, VIEWS_ROWS } from './database-fixtures';
import { pngBytes } from './fixtures/media';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi, uploadIn } from './helpers';

// Plan 5 Task 6: the board and list views on "Görevler (görünümler)" (250 rows, Durum a status of
// Başlanmadı / Sürüyor / Tamamlandı / Engelli). Cards move between columns by dragging (pointer
// events) and by keyboard; a refused drop never sends a request; columns move, hide and add rows;
// card previews come from one batched previews request; column calculations, swimlanes and the
// per-column "Daha fazla yükle" (25 a column); the list view. Each test adds its own view, so no
// test changes another's. createWatch fails the run on any console error, Content-Security-Policy
// violation or unexpected ≥ 400 answer.

// The server's refusal of a move onto a row locked meanwhile (409 page_locked) is provoked on purpose.
const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/, /^owner 409 POST \/api\/databases\/[0-9a-f-]{36}\/rows\/move$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let db = '';
let ts = '';
let props: Record<string, string> = {};

const column = (page: Page, key: string) => page.locator(`[data-testid="board-column"][data-group="${key}"]`);
const cardIn = (col: Locator, title: string) => col.locator('[data-testid="board-card"]').filter({ has: col.page().locator('.board-card-name', { hasText: new RegExp(`^${title}$`) }) });
const head = (page: Page, key: string) => page.locator(`[data-testid="board-column-head"][data-group="${key}"]`);
const isMove = (r: Request) => r.method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/rows/move`;
const settled = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestIdleCallback(() => done(), { timeout: 2000 })));

/** A new view of Görevler (its id). */
async function addView(view: Record<string, unknown>): Promise<string> {
  const r = await apiIn<{ views: { id: string }[] }>(owner, 'PATCH', `/api/databases/${db}/views`, { ops: [{ op: 'add', view }] });
  return r.views.at(-1)!.id;
}
const boardView = (name: string, extra: Record<string, unknown> = {}) => addView({ type: 'board', name, group_by: { property: props['Durum'] }, ...extra });

async function openView(page: Page, view: string) {
  await page.goto(`/p/${db}?v=${encodeURIComponent(view)}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
}
async function openBoard(page: Page, view: string) {
  await openView(page, view);
  await expect(page.getByTestId('board-card').first()).toBeVisible({ timeout: 15_000 });
}
/** The id of the row titled `title`. */
async function rowId(title: string): Promise<string> {
  const r = await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/query`, { filter: { property: 'title', condition: 'equals', value: title }, page_size: 1 });
  return r.rows[0]!.id;
}
async function durumOf(title: string): Promise<string> {
  const r = await apiIn<{ rows: { values: Record<string, unknown> }[] }>(owner, 'POST', `/api/databases/${db}/query`, { filter: { property: 'title', condition: 'equals', value: title }, page_size: 1 });
  return r.rows[0]!.values[props['Durum']!] as string;
}
/** Drags `from` to `to` (`y` px into it) with the pointer moving in steps. */
async function drag(page: Page, from: Locator, to: Locator, y = 6) {
  await from.scrollIntoViewIfNeeded();
  const a = (await from.boundingBox())!;
  await page.mouse.move(a.x + 20, a.y + 10);
  await page.mouse.down();
  await page.mouse.move(a.x + 30, a.y + 20, { steps: 4 });
  const b = (await to.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + y, { steps: 12 });
  await page.mouse.up();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Pano Ekibi', access: 'open' })).teamspace.id;
  db = (await seedViewsDb(owner, ts)).id;
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  const schema = await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'GET', `/api/databases/${db}`);
  props = Object.fromEntries(schema.database.schema.properties.map((p) => [p.name, p.id]));
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('column sum of Sayı under each status', async () => {
  const view = await boardView('Toplamlar', { board: { preview: 'none', files_property: null, size: 'medium', fit_image: false, column_calc: { fn: 'sum', property: props['Sayı'] } } });
  await openBoard(owner, view);
  const sums: Record<string, number> = {};
  for (let i = 0; i < VIEWS_ROWS; i++) sums[rowValues(i).durum] = (sums[rowValues(i).durum] ?? 0) + rowValues(i).sayi;
  // A plain number (Notion's "Sayı" format: no grouping).
  for (const [key, sum] of Object.entries(sums)) await expect(head(owner, key).getByTestId('board-column-count')).toHaveText(String(sum));
  // The default column calculation is the count, from the server.
  const counted = await boardView('Sayılar');
  await openBoard(owner, counted);
  await expect(head(owner, 'bsl').getByTestId('board-column-count')).toHaveText('63');
  await expect(head(owner, 'eng').getByTestId('board-column-count')).toHaveText('62');
});

test('25 cards per column then "Daha fazla yükle" loads the next 25', async () => {
  const view = await boardView('Sayfalı');
  await openBoard(owner, view);
  const bsl = column(owner, 'bsl');
  await expect(bsl.getByTestId('board-card')).toHaveCount(25);
  await expect(column(owner, 'sry').getByTestId('board-card')).toHaveCount(25);
  await bsl.getByTestId('board-load-more').click();
  await expect(bsl.getByTestId('board-card')).toHaveCount(50);
  await bsl.getByTestId('board-load-more').click();
  await expect(bsl.getByTestId('board-card')).toHaveCount(63);
  await expect(bsl.getByTestId('board-load-more')).toHaveCount(0);
});

test('drag a card from "Başlanmadı" to "Tamamlandı"; the table view shows the new status; the member sees it within 2 s', async () => {
  const view = await boardView('Sürükle');
  await openBoard(owner, view);
  await openBoard(member, view);
  const title = rowValues(0).title;
  const moved = owner.waitForResponse((r) => isMove(r.request()) && r.ok());
  const sent = owner.waitForRequest(isMove).then((r) => r.postDataJSON() as unknown);
  const firstDone = await column(owner, 'tmm').getByTestId('board-card').first().getAttribute('data-row');
  await drag(owner, cardIn(column(owner, 'bsl'), title), column(owner, 'tmm').getByTestId('board-card').first(), 4);
  // At once on the mover's board, then for good.
  await expect(cardIn(column(owner, 'tmm'), title)).toBeVisible();
  await moved;
  // Dropped at the top of Tamamlandı: before its first card shown (P5-R81), the source column named (P5-R67).
  expect(await sent).toEqual({ moves: [{ id: await rowId(title), before: firstDone, group: { property: props['Durum'], from: 'bsl', to: 'tmm' } }] });
  expect(await durumOf(title)).toBe('tmm');
  await expect(cardIn(column(member, 'tmm'), title)).toBeVisible({ timeout: 2_000 });
  // First in Tamamlandı (`before` its first card, P5-R81).
  await expect(column(member, 'tmm').getByTestId('board-card').first()).toHaveAttribute('data-row', await rowId(title));
  await expect(cardIn(column(member, 'bsl'), title)).toHaveCount(0);
  // The table view (the first) shows the new status.
  await owner.goto(`/p/${db}`);
  const row = owner.getByTestId('db-table').locator('tbody tr[data-row]').filter({ has: owner.locator('th[data-property="title"] [data-testid="db-cell-value"]', { hasText: new RegExp(`^${title}$`) }) });
  await expect(row.locator(`[data-property="${props['Durum']}"]`)).toContainText('Tamamlandı', { timeout: 15_000 });

  // The keyboard: ⌘/Ctrl+Shift+→ moves the focused card one column on; focus stays on it.
  await openBoard(owner, view);
  const next = rowValues(4).title;
  await cardIn(column(owner, 'bsl'), next).getByTestId('board-card-open').focus();
  const keyed = owner.waitForResponse((r) => isMove(r.request()) && r.ok());
  await owner.keyboard.press('ControlOrMeta+Shift+ArrowRight');
  await keyed;
  await expect(cardIn(column(owner, 'sry'), next)).toBeVisible();
  await expect(cardIn(column(owner, 'sry'), next).getByTestId('board-card-open')).toBeFocused();
  expect(await durumOf(next)).toBe('sry');
});

test('a board grouped by Durum’s groups: a drop into the Tamamlandı group sets its first option', async () => {
  const view = await boardView('Gruplar', { group_by: { property: props['Durum'], by: 'group' } });
  await openBoard(owner, view);
  await expect(head(owner, 'complete').getByTestId('board-column-name')).toHaveText('Tamamlandı');
  // Görev 9 (Başlanmadı, the Yapılacak group) into Tamamlandı.
  const title = rowValues(8).title;
  const moved = owner.waitForResponse((r) => isMove(r.request()) && r.ok());
  await drag(owner, cardIn(column(owner, 'to_do'), title), column(owner, 'complete').getByTestId('board-card').first(), 4);
  await expect(cardIn(column(owner, 'complete'), title)).toBeVisible();
  await moved;
  expect(await durumOf(title)).toBe('tmm');
});

test('a refused drop returns the card and shows a toast (board grouped by a formula text)', async () => {
  await apiIn(owner, 'PATCH', `/api/databases/${db}/schema`, { ops: [{ op: 'add', property: { name: 'Durum metni', type: 'formula', config: { expression: 'if(prop("Sayı") > 100, "Büyük", "Küçük")' } } }] });
  const formula = (await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'GET', `/api/databases/${db}`)).database.schema.properties.find((p) => p.name === 'Durum metni')!.id;
  const view = await addView({ type: 'board', name: 'Formül', group_by: { property: formula } });
  await openBoard(owner, view);
  const title = rowValues(3).title;
  const small = column(owner, 'Küçük');
  await expect(cardIn(small, title)).toBeVisible();
  let asked = 0;
  const count = (r: Request) => void (isMove(r) && asked++);
  owner.on('request', count);
  // Cards are tall here (every property shows): the target is a card at the same height, in view with the source.
  await drag(owner, cardIn(small, title), column(owner, 'Büyük').getByTestId('board-card').nth(5), 4);
  await expect(owner.getByText('Bu karta “Durum metni” alanından dolayı taşınamaz.')).toBeVisible();
  await expect(cardIn(small, title)).toBeVisible();
  await expect(cardIn(column(owner, 'Büyük'), title)).toHaveCount(0);
  await settled(owner);
  owner.off('request', count);
  expect(asked).toBe(0);
  // A sorted board refuses a reorder inside a column, with its own toast.
  const sortedView = await boardView('Sıralı', { sorts: [{ property: props['Sayı'], direction: 'descending' }] });
  await openBoard(owner, sortedView);
  const eng = column(owner, 'eng');
  const first = eng.getByTestId('board-card').first();
  await drag(owner, first, eng.getByTestId('board-card').nth(3), 30);
  await expect(owner.getByText('Sıralama açıkken kartlar sütun içinde taşınamaz.')).toBeVisible();
  // A column change on a sorted board writes only the value: no move, the database order stays (review M4).
  const card = eng.getByTestId('board-card').first();
  const moving = (await card.locator('.board-card-name').innerText()).trim();
  let moves = 0;
  const countMoves = (r: Request) => void (isMove(r) && moves++);
  owner.on('request', countMoves);
  const movingId = await rowId(moving);
  const written = owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/pages/${movingId}/properties` && r.ok());
  // Sayı is the fixture row's index (Görev n holds n − 1): Sürüyor's first cards, Sayı descending, with the moved card among them.
  const sayis = async () => (await column(owner, 'sry').locator('.board-card-name').allInnerTexts()).map((t) => Number(t.replace('Görev ', '')) - 1);
  await expect(column(owner, 'sry').getByTestId('board-card').first()).toBeVisible();
  const want = [...(await sayis()), Number(moving.replace('Görev ', '')) - 1].sort((x, y) => y - x).slice(0, 6);
  await drag(owner, card, column(owner, 'sry').getByTestId('board-card').first(), 4);
  // At once at its sorted place among Sürüyor's cards (Sayı descending; re-review N4), and so after
  // the write (polled against the known order, review M9).
  await expect(cardIn(column(owner, 'sry'), moving)).toBeVisible();
  await expect.poll(async () => (await sayis()).slice(0, 6)).toEqual(want);
  await written;
  await expect(cardIn(column(owner, 'sry'), moving)).toBeVisible();
  await expect.poll(async () => (await sayis()).slice(0, 6)).toEqual(want);
  owner.off('request', countMoves);
  expect(moves).toBe(0);
  expect(await durumOf(moving)).toBe('sry');
});

test('drag the "Sürüyor" column first; reload keeps it', async () => {
  const view = await boardView('Sütunlar');
  await openBoard(owner, view);
  const heads = owner.locator('.board-head-row [data-testid="board-column-head"]');
  await expect(heads.first()).toHaveAttribute('data-group', 'bsl');
  // A status lists its options by status group: Başlanmadı, Sürüyor, Engelli, Tamamlandı.
  const order = () => heads.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.group));
  expect(await order()).toEqual(['bsl', 'sry', 'eng', 'tmm']);
  const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views` && r.ok());
  await drag(owner, head(owner, 'sry').getByTestId('board-column-grip'), head(owner, 'bsl'), 10);
  await saved;
  await expect(heads.first()).toHaveAttribute('data-group', 'sry');
  await owner.reload();
  await expect(owner.getByTestId('board-card').first()).toBeVisible({ timeout: 15_000 });
  expect(await order()).toEqual(['sry', 'bsl', 'eng', 'tmm']);
});

test('a move the server refuses (the row was locked in another session) returns the card with a toast', async () => {
  const view = await boardView('Reddedilen');
  await openBoard(owner, view);
  const title = rowValues(12).title;
  const id = await rowId(title);
  // The board does not hear of the lock yet: its re-reads wait (the card still looks movable).
  const held: Route[] = [];
  const reads = `**/api/databases/${db}/query`;
  await owner.route(reads, (route) => void held.push(route));
  await apiIn(owner, 'PATCH', `/api/pages/${id}`, { locked: true });
  const refused = owner.waitForResponse((r) => isMove(r.request()) && r.status() === 409);
  await drag(owner, cardIn(column(owner, 'bsl'), title), column(owner, 'tmm').getByTestId('board-card').first(), 4);
  // Shown in Tamamlandı at once, then back in Başlanmadı with the server's reason.
  expect(((await (await refused).json()) as { code: string }).code).toBe('page_locked');
  await expect(owner.getByText('Sayfa kilitli; önce kilidi açın.')).toBeVisible();
  await expect(cardIn(column(owner, 'bsl'), title)).toBeVisible();
  await expect(cardIn(column(owner, 'tmm'), title)).toHaveCount(0);
  await owner.unroute(reads);
  for (const r of held) await r.continue().catch(() => undefined);
  expect(await durumOf(title)).toBe('bsl');
  await apiIn(owner, 'PATCH', `/api/pages/${id}`, { locked: false });
});

test('hide a column; it appears under Gizli gruplar', async () => {
  const view = await boardView('Gizlenen');
  await openBoard(owner, view);
  await head(owner, 'eng').getByTestId('board-column-menu').click();
  await owner.getByRole('menu').getByRole('menuitem', { name: 'Gizle' }).click();
  await expect(head(owner, 'eng')).toHaveCount(0);
  const hidden = owner.getByTestId('board-hidden-groups');
  await expect(hidden).toContainText('Gizli gruplar');
  await expect(hidden.getByTestId('board-hidden-group')).toHaveText(['Engelli']);
  // Shown again from there.
  await hidden.getByRole('button', { name: '“Engelli” grubunu göster' }).click();
  await expect(head(owner, 'eng')).toBeVisible();
  await expect(owner.getByTestId('board-hidden-groups')).toHaveCount(0);
});

test('"+" in a column creates a row with that status', async () => {
  const view = await boardView('Ekle');
  await openBoard(owner, view);
  const count = head(owner, 'eng').getByTestId('board-column-count');
  const before = Number(await count.innerText());
  const created = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/rows/from-template` && r.ok());
  await head(owner, 'eng').getByTestId('board-column-add').click();
  const res = await created;
  const id = ((await res.json()) as { rows: { id: string }[] }).rows[0]!.id;
  // At the top of Engelli, its title focused; the count from the server follows.
  await expect(column(owner, 'eng').getByTestId('board-card').first()).toHaveAttribute('data-row', id);
  await expect(column(owner, 'eng').getByTestId('board-card').first().getByTestId('board-card-open')).toBeFocused();
  await expect(count).toHaveText(String(before + 1));
  const r = await apiIn<{ rows: { id: string; values: Record<string, unknown> }[] }>(owner, 'POST', `/api/databases/${db}/query`, { ids: [id] });
  expect(r.rows[0]!.values[props['Durum']!]).toBe('eng');
  // "Yeni sayfa" at the foot adds one too.
  await column(owner, 'sry').getByTestId('board-add-card').scrollIntoViewIfNeeded();
  const footCreated = owner.waitForResponse((r2) => r2.request().method() === 'POST' && new URL(r2.url()).pathname === `/api/databases/${db}/rows/from-template` && r2.ok());
  await column(owner, 'sry').getByTestId('board-add-card').click();
  const footId = ((await (await footCreated).json()) as { rows: { id: string }[] }).rows[0]!.id;
  const fr = await apiIn<{ rows: { values: Record<string, unknown> }[] }>(owner, 'POST', `/api/databases/${db}/query`, { ids: [footId] });
  expect(fr.rows[0]!.values[props['Durum']!]).toBe('sry');
});

test('card preview: cover, content and files; opening the board makes one previews request', async () => {
  // Görev 2 (Sürüyor): a gradient cover and an image in a files property; Görev 6 (Sürüyor): a body
  // mentioning a page the member cannot see.
  const cover = await rowId(rowValues(1).title);
  const content = await rowId(rowValues(5).title);
  await apiIn(owner, 'PATCH', `/api/pages/${cover}`, { cover: 'gradient:1' });
  await apiIn(owner, 'PATCH', `/api/databases/${db}/schema`, { ops: [{ op: 'add', property: { name: 'Görseller', type: 'files' } }] });
  const files = (await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'GET', `/api/databases/${db}`)).database.schema.properties.find((p) => p.name === 'Görseller')!.id;
  const url = await uploadIn(owner, cover, 'foto.png', 'image/png', pngBytes(40, 30, [40, 120, 200]));
  await apiIn(owner, 'PATCH', `/api/pages/${cover}/properties`, { values: { [files]: [{ name: 'rapor.pdf', url }, { name: 'foto.png', url }] } });
  const secret = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'private', id: (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id }, title: 'Gizli plan' })).page.id;
  await apiIn(owner, 'PUT', `/api/pages/${content}/content`, {
    mode: 'replace',
    blocks: [
      { id: crypto.randomUUID(), type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Toplantı özeti', styles: {} }], children: [] },
      {
        id: crypto.randomUUID(), type: 'paragraph', props: {},
        content: [{ type: 'text', text: 'Bakınız ', styles: {} }, { type: 'mention', props: { kind: 'page', id: secret, date: '', label: 'Gizli plan' } }],
        children: [],
      },
    ],
  });
  const settings = (preview: string) => ({ board: { preview, files_property: null, size: 'medium', fit_image: false, column_calc: { fn: 'count', property: 'title' } } });
  const coverView = await boardView('Kapak', settings('cover'));
  const contentView = await boardView('İçerik', settings('content'));
  const filesView = await boardView('Dosyalar', settings('files'));

  await openBoard(owner, coverView);
  await expect(cardIn(column(owner, 'sry'), rowValues(1).title).getByTestId('board-card-preview')).toHaveAttribute('data-kind', 'fill');
  await openBoard(owner, filesView);
  const image = cardIn(column(owner, 'sry'), rowValues(1).title).getByTestId('board-card-preview');
  await expect(image).toHaveAttribute('data-kind', 'image');
  await expect(image.locator('img')).toHaveAttribute('src', url);

  // Content: one previews request for the cards in view; the member sees the mention as out of reach.
  const asked: string[][] = [];
  const onRequest = (r: Request) => void (r.method() === 'POST' && new URL(r.url()).pathname === '/api/pages/previews' && asked.push((r.postDataJSON() as { ids: string[] }).ids));
  member.on('request', onRequest);
  await openBoard(member, contentView);
  const card = cardIn(column(member, 'sry'), rowValues(5).title);
  await expect(card.getByTestId('board-card-preview')).toContainText('Toplantı özeti');
  await expect(card.getByTestId('board-card-preview')).toContainText('Erişilemeyen sayfa');
  await expect(card.getByTestId('board-card-preview')).not.toContainText('Gizli plan');
  await settled(member);
  member.off('request', onRequest);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(content);
  expect(asked[0]!.length).toBeLessThanOrEqual(50);
});

test('sub-group by Sorumlu shows swimlanes named for every person', async () => {
  const view = await boardView('Kulvarlar', { sub_group_by: { property: props['Sorumlu'] } });
  for (const page of [owner, member]) {
    await openBoard(page, view);
    const lanes = page.getByTestId('board-lane');
    await expect(lanes).toHaveCount(2);
    await expect(page.getByTestId('board-lane-name')).toHaveText([OWNER.name, 'Boş']);
    // A collapsed swimlane hides its cards.
    const firstLane = lanes.first();
    await expect(firstLane.getByTestId('board-card').first()).toBeVisible();
    await firstLane.getByTestId('board-lane-toggle').click();
    await expect(firstLane.getByTestId('board-card')).toHaveCount(0);
    await firstLane.getByTestId('board-lane-toggle').click();
  }
});

test('list view: groups and opening a row', async () => {
  const view = await addView({ type: 'list', name: 'Liste', group_by: { property: props['Durum'] }, open_in: 'full' });
  await openView(owner, view);
  const groups = owner.getByTestId('db-list-group');
  await expect(groups).toHaveCount(4);
  await expect(groups.first().getByTestId('db-list-group-count')).toHaveText(/^\d+$/);
  await expect(owner.getByTestId('db-list-row').first()).toBeVisible();
  // No column headers; properties as chips on the line.
  await expect(owner.getByTestId('db-list').locator('thead, [role="columnheader"]')).toHaveCount(0);
  await expect(owner.getByTestId('db-list-row').first().locator(`[data-property="${props['Sayı']}"]`)).toBeVisible();
  // A collapsed group hides its rows.
  const rowsBefore = await owner.getByTestId('db-list-row').count();
  await groups.first().getByRole('button').click();
  await expect.poll(() => owner.getByTestId('db-list-row').count()).toBeLessThan(rowsBefore);
  await groups.first().getByRole('button').click();
  // Opening a row: the view opens rows as full pages.
  const first = owner.getByTestId('db-list-row').first();
  const id = await first.getAttribute('data-row');
  await first.getByTestId('db-list-open').click();
  await expect(owner).toHaveURL(new RegExp(`/p/${id}`));
});

test('a board card’s "⋯" duplicates it and its right click deletes it; the column figure follows at once (P5-R83 I3)', async () => {
  const view = await boardView('Kart menüsü');
  await openBoard(owner, view);
  const title = 'Görev 9';
  const id = await rowId(title);
  const col = column(owner, await durumOf(title));
  const figure = head(owner, await durumOf(title)).getByTestId('board-column-count');
  const before = Number(await figure.innerText());
  const target = cardIn(col, title);
  await target.hover();
  await target.getByTestId('db-row-more').click();
  const menu = owner.getByRole('menu', { name: `${title}: satır işlemleri` });
  await expect(menu.getByRole('menuitem')).toHaveText(['Çoğalt', 'Sil']);
  const copied = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/pages/${id}/duplicate` && r.status() === 201);
  await menu.getByRole('menuitem', { name: 'Çoğalt' }).click();
  const copy = ((await (await copied).json()) as { page: { id: string } }).page.id;
  await expect(cardIn(col, title)).toHaveCount(2, { timeout: 10_000 });
  await expect(figure).toHaveText(String(before + 1));
  // The copy sits right after the card.
  const order = await col.getByTestId('board-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-row')));
  expect(order.indexOf(copy)).toBe(order.indexOf(id) + 1);
  // A right click on the copy: "Sil" takes it out at once, the column figure with it.
  const trashed = owner.waitForResponse((r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === `/api/pages/${copy}` && r.ok());
  await col.locator(`[data-testid="board-card"][data-row="${copy}"]`).click({ button: 'right' });
  await owner.getByRole('menu', { name: `${title}: satır işlemleri` }).getByRole('menuitem', { name: 'Sil' }).click();
  await trashed;
  await expect(cardIn(col, title)).toHaveCount(1);
  await expect(figure).toHaveText(String(before));
  await expect(owner.getByText('Satır çöp kutusuna taşındı.')).toBeVisible();
});

test('a board card past the 300 rows a notice re-reads shows another session’s edit while in view, and once scrolled to (P5-R83 I2)', async () => {
  test.setTimeout(120_000);
  // Grouped by Etiketler with every card loaded (load limit 100): Acil holds 84 cards, so a notice
  // re-reads at most 60 a column (300 rows over five columns).
  const view = await addView({ type: 'board', name: 'Etiket panosu', group_by: { property: props['Etiketler'] }, load_limit: 100, hidden: [] });
  await openBoard(owner, view);
  const acil = column(owner, 'acil');
  await expect(acil.getByTestId('board-card')).toHaveCount(84, { timeout: 15_000 });
  const sayi = (col: Locator, title: string) => cardIn(col, title).locator(`[data-property="${props['Sayı']}"]`);
  // In view: the column's last card, edited by the member.
  await cardIn(acil, 'Görev 250').scrollIntoViewIfNeeded();
  await apiIn(member, 'PATCH', `/api/pages/${await rowId('Görev 250')}/properties`, { values: { [props['Sayı']!]: 771 } });
  await expect(sayi(acil, 'Görev 250')).toHaveText('771', { timeout: 10_000 });
  // Out of view: the last card of Tasarım (the third column, past what the notice can re-read)
  // edited while the reader is at the top; read by id once scrolled to.
  const tsrm = column(owner, 'tsrm');
  await cardIn(acil, 'Görev 1').scrollIntoViewIfNeeded();
  const notice = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/query` && r.ok());
  await apiIn(member, 'PATCH', `/api/pages/${await rowId('Görev 248')}/properties`, { values: { [props['Sayı']!]: 772 } });
  await notice;
  await cardIn(tsrm, 'Görev 248').scrollIntoViewIfNeeded();
  await expect(sayi(tsrm, 'Görev 248')).toHaveText('772', { timeout: 10_000 });
});

test('a list with every row loaded shows another session’s edit at row 250 while in view, and once scrolled to (P5-R83 I2)', async () => {
  test.setTimeout(120_000);
  const view = await addView({ type: 'list', name: 'Uzun liste', load_limit: 100, hidden: [] });
  await openView(owner, view);
  const rows = owner.getByTestId('db-list-row');
  await expect(rows).toHaveCount(100, { timeout: 15_000 });
  for (const n of [200, 250]) {
    await owner.getByTestId('db-load-more').click();
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(n);
  }
  const line = (title: string) => rows.filter({ has: owner.locator('.db-list-title', { hasText: new RegExp(`^${title}$`) }) });
  const sayi = (title: string) => line(title).locator(`[data-property="${props['Sayı']}"]`);
  await line('Görev 250').scrollIntoViewIfNeeded();
  await apiIn(member, 'PATCH', `/api/pages/${await rowId('Görev 250')}/properties`, { values: { [props['Sayı']!]: 773 } });
  await expect(sayi('Görev 250')).toHaveText('773', { timeout: 10_000 });
  await line('Görev 1').scrollIntoViewIfNeeded();
  const notice = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/query` && r.ok());
  await apiIn(member, 'PATCH', `/api/pages/${await rowId('Görev 240')}/properties`, { values: { [props['Sayı']!]: 774 } });
  await notice;
  await line('Görev 240').scrollIntoViewIfNeeded();
  await expect(sayi('Görev 240')).toHaveText('774', { timeout: 10_000 });
});
