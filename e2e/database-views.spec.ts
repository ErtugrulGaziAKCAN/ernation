import { expect, test, type BrowserContext, type Page, type Response } from '@playwright/test';
import { meetingRows, MEETING_WORD, seedViewsDb, VIEWS_ROWS } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 5 Task 3: view tabs, the view bar and the view-aware store. The owner adds, renames,
// duplicates, drags and deletes views; a view's link opens that view; Özellikler hides a property
// and reorders two, and a member (edit_content) sees the same; the in-view search; a member below
// `edit` gets no view controls; switching views is one request (F27). createWatch fails the run
// on any console error, Content-Security-Policy violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let db = '';
let props: Record<string, string> = {};

const tabs = (page: Page) => page.getByTestId('db-view-tab');
const tabNames = (page: Page) => tabs(page).locator('.db-tab-name').allInnerTexts();
const activeTab = (page: Page) => page.locator('[data-testid="db-view-tab"][aria-selected="true"]');
/** The page has run its idle callbacks: every request the last step started has been sent. */
const settled = (page: Page) => page.evaluate(() => new Promise<void>((done) => requestIdleCallback(() => done(), { timeout: 2000 })));
const viewsSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views` && r.ok());
const queried = (page: Page) => page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/query` && r.ok());
const headers = (page: Page) => page.getByTestId('db-table').locator('thead th[data-property]').evaluateAll((ths) => ths.map((th) => (th as HTMLElement).dataset.property!));
const bodyRows = (page: Page) => page.getByTestId('db-table').locator('tbody tr[data-row]');

async function openDb(page: Page, path = `/p/${db}`) {
  await page.goto(path);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  // The view shown: the table, or from the first test on the board "Durum panosu", first (its own renderer, Task 6).
  await expect(page.locator('[data-testid="db-table"] tbody tr[data-row], [data-testid="board-card"], [data-testid="board-ungrouped"]').first()).toBeVisible({ timeout: 15_000 });
}
const viewIdOf = (page: Page) => new URL(page.url()).searchParams.get('v');

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Görünüm Ekibi', access: 'open' })).teamspace.id;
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

test('add a Pano view, rename it "Durum panosu", duplicate, drag it first, delete the copy; reload keeps the order', async () => {
  await openDb(owner);
  expect(await tabNames(owner)).toEqual(['Tablo']);
  // "+": the name starts as the type's; choosing Pano adds it at the end and shows it.
  await owner.getByTestId('db-add-view').click();
  const add = owner.getByRole('dialog', { name: 'Görünüm ekle' });
  await expect(add.getByTestId('db-add-view-name')).toHaveValue('Tablo');
  let saved = viewsSaved(owner);
  await add.locator('[data-testid="db-add-view-type"][data-type="board"]').click();
  await saved;
  await expect(activeTab(owner)).toContainText('Pano');
  await expect.poll(() => viewIdOf(owner)).not.toBeNull();
  const board = viewIdOf(owner)!;
  // A board draws its own renderer (Task 6): columns when grouped, else the ungrouped note.
  await expect(owner.locator('[data-testid="board"], [data-testid="board-ungrouped"]')).toBeVisible();
  await expect(owner.getByTestId('db-table')).toHaveCount(0);

  await owner.getByTestId('db-view-tab-menu').click();
  await owner.getByRole('menuitem', { name: 'Yeniden adlandır' }).click();
  const rename = owner.getByTestId('db-view-rename');
  await rename.fill('Durum panosu');
  saved = viewsSaved(owner);
  await rename.press('Enter');
  await saved;
  await expect(activeTab(owner)).toHaveText('Durum panosu');

  await owner.getByTestId('db-view-tab-menu').click();
  saved = viewsSaved(owner);
  await owner.getByRole('menuitem', { name: 'Çoğalt' }).click();
  await saved;
  await expect.poll(() => tabNames(owner)).toEqual(['Tablo', 'Durum panosu', 'Durum panosu']);
  await expect.poll(() => viewIdOf(owner)).not.toBe(board);
  const copy = viewIdOf(owner)!;

  // Drag the original to the left half of the first tab: it goes first.
  saved = viewsSaved(owner);
  await owner.locator(`[data-testid="db-view-tab"][data-view="${board}"]`).dragTo(tabs(owner).first(), { targetPosition: { x: 4, y: 10 } });
  await saved;
  await expect.poll(() => tabs(owner).evaluateAll((b) => b.map((x) => (x as HTMLElement).dataset.view))).toEqual([board, expect.any(String), copy]);

  // Delete the copy (the tab shown): a confirm first.
  await owner.getByTestId('db-view-tab-menu').click();
  await owner.getByRole('menuitem', { name: 'Sil' }).click();
  const confirm = owner.getByRole('dialog', { name: 'Sil' });
  await expect(confirm).toContainText('“Durum panosu” görünümü silinsin mi?');
  saved = viewsSaved(owner);
  await confirm.getByRole('button', { name: 'Sil' }).click();
  await saved;
  await expect.poll(() => tabNames(owner)).toEqual(['Durum panosu', 'Tablo']);
  // The address named the deleted view: it now names the one shown.
  await expect.poll(() => viewIdOf(owner)).not.toBe(copy);

  await openDb(owner);
  expect(await tabNames(owner)).toEqual(['Durum panosu', 'Tablo']);
  await expect(activeTab(owner)).toHaveText('Durum panosu');

  // The keyboard moves a tab too (⌘⇧→ / ⌘⇧←, Ctrl+Shift elsewhere), and focus stays on it.
  await activeTab(owner).focus();
  saved = viewsSaved(owner);
  await owner.keyboard.press('ControlOrMeta+Shift+ArrowRight');
  await saved;
  await expect.poll(() => tabNames(owner)).toEqual(['Tablo', 'Durum panosu']);
  await expect(activeTab(owner)).toBeFocused();
  saved = viewsSaved(owner);
  await owner.keyboard.press('ControlOrMeta+Shift+ArrowLeft');
  await saved;
  await expect.poll(() => tabNames(owner)).toEqual(['Durum panosu', 'Tablo']);
});

test('copy link to view opens that view in a new tab', async () => {
  await openDb(owner);
  const table = tabs(owner).nth(1);
  const tableId = (await table.getAttribute('data-view'))!;
  const q = queried(owner);
  await table.click();
  await q;
  await expect(activeTab(owner)).toHaveText('Tablo');
  await owner.getByTestId('db-view-settings').click();
  await owner.getByRole('menuitem', { name: 'Görünüm bağlantısını kopyala' }).click();
  await expect(owner.getByText('Bağlantı kopyalandı')).toBeVisible();
  const link = await owner.evaluate(() => navigator.clipboard.readText());
  expect(link).toBe(`${new URL(owner.url()).origin}/p/${db}?v=${tableId}`);
  const other = await ownerCtx.newPage();
  watch(other, 'owner');
  await other.goto(link);
  await expect(other.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(activeTab(other)).toHaveText('Tablo');
  expect(new URL(other.url()).searchParams.get('v')).toBe(tableId);
  await other.close();
});

test('hide Etiketler from Properties and drag Tarih before Sayı; the member sees the same after reload', async () => {
  await openDb(owner);
  await tabs(owner).nth(1).click();
  await expect(activeTab(owner)).toHaveText('Tablo');
  const tableView = viewIdOf(owner)!;
  await owner.getByTestId('db-view-settings').click();
  await owner.getByRole('menuitem', { name: 'Özellikler' }).click();
  const panel = owner.getByRole('dialog', { name: 'Özellikler' });
  let saved = viewsSaved(owner);
  await panel.getByRole('button', { name: '“Etiketler” özelliğini gizle' }).click();
  await saved;
  await expect(panel.getByRole('list', { name: 'Gizli özellikler' })).toContainText('Etiketler');
  // The title has no eye: it is never hidden.
  await expect(panel.locator(`[data-property="title"]`).getByTestId('db-props-eye')).toHaveCount(0);
  saved = viewsSaved(owner);
  await panel.locator(`[data-property="${props.Tarih}"]`).getByTestId('db-props-handle').dragTo(panel.locator(`[data-property="${props['Sayı']}"]`), { targetPosition: { x: 40, y: 2 } });
  await saved;
  await owner.keyboard.press('Escape');
  const expectColumns = async (page: Page) => {
    await expect.poll(() => headers(page)).not.toContain(props.Etiketler);
    const cols = await headers(page);
    expect(cols.indexOf(props.Tarih!)).toBeLessThan(cols.indexOf(props['Sayı']!));
  };
  await expectColumns(owner);
  await openDb(member, `/p/${db}?v=${tableView}`);
  await expectColumns(member);
  await member.reload();
  await expect(bodyRows(member).first()).toBeVisible({ timeout: 15_000 });
  await expectColumns(member);
});

test('search "toplantı" leaves the matching rows and the count in the toolbar', async () => {
  await openDb(owner);
  // The board is the first view (the first test): the table is the second tab.
  const shown = queried(owner);
  await tabs(owner).nth(1).click();
  await shown;
  await expect(activeTab(owner)).toHaveText('Tablo');
  // The virtual table (Task 5): every row of the view is an item (the ones not loaded yet too), plus the header and calculation rows.
  const grid = owner.getByTestId('db-table').locator('table');
  await expect.poll(async () => Number(await grid.getAttribute('aria-rowcount'))).toBeGreaterThanOrEqual(VIEWS_ROWS + 2);
  const all = (await grid.getAttribute('aria-rowcount'))!;
  await owner.getByTestId('db-search-open').click();
  const box = owner.getByTestId('db-search');
  await expect(box).toBeFocused();
  await expect(box).toHaveAttribute('placeholder', 'Bu görünümde ara…');
  let q = queried(owner);
  await box.fill(MEETING_WORD);
  await q;
  await expect(bodyRows(owner)).toHaveCount(meetingRows);
  await expect(owner.getByTestId('db-search-count')).toHaveText(`${meetingRows} satır`);
  q = queried(owner);
  await box.fill('bulunmayan kelime');
  await q;
  await expect(owner.getByTestId('db-search-empty')).toHaveText('Aramanızla eşleşen satır yok.');
  q = queried(owner);
  await box.press('Escape');
  await q;
  await expect(grid).toHaveAttribute('aria-rowcount', all);
});

test('a member with edit_content sees no tab menu, no "+" and no Properties toggles', async () => {
  await openDb(member);
  await expect(tabs(member)).toHaveCount(2);
  await expect(member.getByTestId('db-add-view')).toHaveCount(0);
  await expect(member.getByTestId('db-view-tab-menu')).toHaveCount(0);
  // A right-click on a tab opens nothing; clicking the shown one opens nothing either.
  await activeTab(member).click({ button: 'right' });
  await activeTab(member).click();
  await expect(member.getByRole('menu')).toHaveCount(0);
  // "⋯" holds the view's link, "Dışa aktar" (anyone who can view exports, Plan 6 Task 9) and the
  // database settings (whose changes are disabled for them, Task 9).
  await member.getByTestId('db-view-settings').click();
  const settings = member.getByRole('menu', { name: 'Görünüm ayarları' });
  await expect(settings.getByRole('menuitem')).toHaveText(['Görünüm bağlantısını kopyala', 'Dışa aktar', 'CSV ile birleştir', 'Veritabanı ayarları']);
  await member.keyboard.press('Escape');
  await expect(member.getByTestId('db-props-eye')).toHaveCount(0);
  // Rows stay theirs to write.
  await expect(member.getByTestId('db-new-row')).toBeVisible();
});

test('switching views is one query request (F27)', async () => {
  const seen: string[] = [];
  const onRequest = (r: { url(): string; method(): string }) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith(`/api/databases/${db}`)) seen.push(`${r.method()} ${path.slice(`/api/databases/${db}`.length) || '/'}`);
  };
  owner.on('request', onRequest);
  owner.on('websocket', (ws) => {
    if (ws.url().endsWith(`/api/databases/${db}/live`)) seen.push('WS /live');
  });
  const live = owner.waitForEvent('websocket', (ws) => ws.url().endsWith(`/api/databases/${db}/live`));
  // The second query is the re-read once the socket is open.
  let answers = 0;
  const reread = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/query` && ++answers === 2);
  await openDb(owner);
  await live;
  await reread;
  await settled(owner);
  // The schema and views, the first page, the live socket, and the first page again once the
  // socket is open (Plan 4's M2: a change made before it opened is not missed).
  expect(seen.sort()).toEqual(['GET /', 'POST /query', 'POST /query', 'WS /live'].sort());
  seen.length = 0;
  const answered: Promise<Response> = queried(owner);
  await tabs(owner).nth(1).click();
  await answered;
  await expect(activeTab(owner)).toHaveText('Tablo');
  await settled(owner);
  expect(seen).toEqual(['POST /query']);
  owner.off('request', onRequest);
});
