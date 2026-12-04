import { expect, test, type BrowserContext, type Locator, type Page, type Request, type Route } from '@playwright/test';
import { apiIn, createWatch, OWNER, signInViaUi, titleBox } from './helpers';
import { altGr, compose, TURKISH_Q_ALTGR } from './polish-keys';

// Plan 6 Task 13: editor and database findings of the Plan 5 smoke. The first "/" shows the slash
// menu at once, also where no animation frame comes (never a literal slash with no menu); keys
// typed while an inline database's new row is made land in its title cell, not the page above it;
// a new Board view on a database with no select or status property makes a "Durum" status
// property and groups by it, as Notion does. createWatch fails the run on any console error, Content-Security-Policy violation
// or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);

let ownerCtx: BrowserContext;
let owner: Page;
let ts = '';
const mac = process.platform === 'darwin';

const bodyOf = (page: Page) => page.getByTestId('editor-body');
const menu = (page: Page) => page.getByTestId('suggestion-menu');
const dbBlocks = (page: Page) => bodyOf(page).getByTestId('database-block');

type Block = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: Block[] };

async function newPage(title: string): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title })).page.id;
}
async function write(id: string, markdown: string) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
}
async function blocksOf(id: string): Promise<Block[]> {
  return JSON.parse((await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content?format=json`)).content) as Block[];
}
async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}
/** The line showing `text`, by its inline content. */
const line = (page: Page, text: string): Locator => bodyOf(page).locator('.bn-inline-content', { hasText: text }).first();
/** The plain text of the editor's lines. */
const bodyText = (page: Page) => bodyOf(page).evaluate((el) => [...el.querySelectorAll('.bn-inline-content')].map((n) => n.textContent ?? '').join('\n'));

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Cila Editör ${Date.now().toString(36)}`, access: 'closed' })).teamspace.id;
});

test.afterAll(async () => {
  await ownerCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('the first "/" shows the slash menu at once, also in a page that gets no animation frame (a background tab, a busy main thread)', async () => {
  const id = await newPage('İlk eğik çizgi');
  await write(id, 'Birinci satır\n\nİkinci satır');
  for (let round = 0; round < 2; round++) {
    await open(owner, id);
    await line(owner, 'İkinci satır').click();
    await expect(bodyOf(owner)).toBeFocused();
    await owner.keyboard.press(mac ? 'Meta+ArrowRight' : 'End');
    // From here the page gets no animation frame, as a page in the background gets none until it
    // is shown (the smoke ran in such a pane): the menu must not wait for one to be seen.
    await owner.evaluate(() => {
      const w = window as unknown as { ernRaf?: typeof requestAnimationFrame; requestAnimationFrame: typeof requestAnimationFrame };
      w.ernRaf = w.requestAnimationFrame;
      w.requestAnimationFrame = () => 0;
    });
    await owner.keyboard.type('/');
    await expect(menu(owner), `round ${round + 1}`).toBeVisible();
    // Seen, not only there: once its own short opening animation (a CSS one, no frame callback) is
    // over, nothing it is drawn in is transparent. Before, its layer stayed at opacity 0 until a frame.
    const opacity = () =>
      menu(owner).evaluate((el) => {
        let o = 1;
        for (let n: Element | null = el; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
        return o;
      });
    await expect.poll(opacity, { message: `round ${round + 1}`, timeout: 2000 }).toBe(1);
    await owner.evaluate(() => {
      const w = window as unknown as { ernRaf?: typeof requestAnimationFrame; requestAnimationFrame: typeof requestAnimationFrame };
      if (w.ernRaf) w.requestAnimationFrame = w.ernRaf;
    });
    await owner.keyboard.press('Escape');
    await expect(menu(owner)).toBeHidden();
    // Escape keeps the typed "/" as text (BlockNote's menu): take it out again.
    await owner.keyboard.press('Backspace');
    await expect.poll(() => bodyText(owner)).not.toContain('/');
  }
  await expect.poll(async () => JSON.stringify(await blocksOf(id)), { timeout: 10_000 }).not.toContain('/');
});

test('"Yeni" in an inline database puts the caret in the new row\'s title cell: the keys go there, not to the page above', async () => {
  const host = await newPage('Satır içi yeni');
  await write(host, 'Üst metin');
  await open(owner, host);
  await line(owner, 'Üst metin').click();
  await owner.keyboard.press(mac ? 'Meta+ArrowRight' : 'End');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('/');
  await expect(menu(owner)).toBeVisible();
  await owner.keyboard.type('Veritabanı - Satır');
  await expect(menu(owner).getByRole('option').first()).toContainText('Veritabanı - Satır içi');
  const made = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/databases' && r.ok());
  await owner.keyboard.press('Enter');
  const db = ((await (await made).json()) as { page: { id: string } }).page.id;
  await expect(dbBlocks(owner).getByTestId('db-table')).toBeVisible({ timeout: 15_000 });

  // As a person comes back to it: the page opened afresh, the caret in its text, then "Yeni" (the
  // view bar's) or "Yeni" under the table, and typing at once, while the row is still being made
  // (slowed here as on a real network): the keys go to the new row's title, none to the page.
  const rows = new RegExp(`/api/databases/${db}/rows(/from-template)?$`);
  const slow = async (route: Route) => {
    await new Promise((done) => setTimeout(done, 800));
    await route.continue();
  };
  await owner.route(rows, slow);
  const reopen = async () => {
    await open(owner, host);
    await expect(dbBlocks(owner).getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
    await line(owner, 'Üst metin').click();
    await expect(bodyOf(owner)).toBeFocused();
  };
  const created = () => owner.waitForResponse((r) => r.request().method() === 'POST' && rows.test(new URL(r.url()).pathname) && r.ok());
  const rowIdOf = async (answer: Promise<{ json(): Promise<unknown> }>) => ((await (await answer).json()) as { rows: { id: string }[] }).rows[0]!.id;
  const cell = () => dbBlocks(owner).getByTestId('db-cell-input');
  const titled = (text: string) => dbBlocks(owner).getByRole('button', { name: text, exact: true });
  // Round 1: "Yeni" on the view bar and plain typing; round 2: "Yeni" under the table and an IME
  // composition, Turkish-Q AltGr and a Mac's Option characters (they went to the page body before).
  const rounds = [
    { button: () => dbBlocks(owner).getByTestId('db-new-row'), type: async () => owner.keyboard.type('Yeni satır 1'), want: 'Yeni satır 1' },
    {
      button: () => dbBlocks(owner).getByTestId('db-add-row'),
      type: async () => {
        await owner.keyboard.type('Yeni ');
        await compose(owner, 'にほん', '日本');
        await altGr(owner, TURKISH_Q_ALTGR);
      },
      want: 'Yeni 日本@#{',
    },
  ];
  for (const round of rounds) {
    await reopen();
    const answer = created();
    await round.button().click();
    await round.type();
    const rowId = await rowIdOf(answer);
    await expect(cell()).toBeFocused();
    await expect(cell()).toHaveValue(round.want);
    // Typing goes on in the cell itself.
    await owner.keyboard.type('!');
    await expect(cell()).toHaveValue(`${round.want}!`);
    const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/pages/${rowId}/properties`) && r.ok());
    await owner.keyboard.press('Enter');
    await saved;
    await expect(titled(`${round.want}!`)).toBeVisible();
    // The page's own text did not change.
    expect(await bodyText(owner)).not.toMatch(/Yeni|日本|@|Çift|Sonra/);
  }

  // A double "Yeni": two rows, and what was typed lands once, in the row of the press made last.
  await reopen();
  // The two rows' ids, in the order their requests were sent.
  const sent: Request[] = [];
  const onSent = (r: Request) => void (r.method() === 'POST' && rows.test(new URL(r.url()).pathname) && sent.push(r));
  owner.on('request', onSent);
  const add = dbBlocks(owner).getByTestId('db-new-row');
  await add.click();
  await add.click({ force: true });
  await owner.keyboard.type('Çift');
  await expect.poll(() => sent.length).toBe(2);
  owner.off('request', onSent);
  const answers = await Promise.all(sent.map(async (r) => (await r.response())!));
  const second = await rowIdOf(Promise.resolve(answers[1]!));
  await expect(cell()).toHaveValue('Çift', { timeout: 10_000 });
  expect(await cell().evaluate((el) => el.closest<HTMLElement>('tr[data-row]')?.dataset.row)).toBe(second);
  await owner.keyboard.press('Enter');
  await expect(titled('Çift')).toHaveCount(1, { timeout: 10_000 });
  await expect(dbBlocks(owner).getByText('ÇiftÇift')).toHaveCount(0);
  expect(await bodyText(owner)).not.toMatch(/Yeni|日本|@|Çift|Sonra/);

  // "Yeni" then ⌘N while the row is being made: the newest press owns the text; the row's cell opens
  // empty and the new page's title gets it, once.
  await reopen();
  const slowPage = async (route: Route) => {
    if (route.request().method() === 'POST') await new Promise((done) => setTimeout(done, 1500));
    await route.continue();
  };
  await owner.route('**/api/pages', slowPage);
  const rowMade = created();
  await dbBlocks(owner).getByTestId('db-new-row').click();
  await owner.keyboard.type('Sonra');
  await owner.keyboard.press('ControlOrMeta+n');
  await owner.keyboard.type(' gelen');
  const rowId = await rowIdOf(rowMade);
  await expect(titleBox(owner)).toHaveText('Sonra gelen', { timeout: 10_000 });
  await owner.unroute('**/api/pages', slowPage);
  const rowTitle = await apiIn<{ page: { title: string } }>(owner, 'GET', `/api/pages/${rowId}`);
  expect(rowTitle.page.title).toBe('');

  await owner.unroute(rows, slow);
  await expect.poll(async () => JSON.stringify(await blocksOf(host)), { timeout: 10_000 }).not.toMatch(/Yeni satır|Çift|Sonra/);
});

test('a new Board view on a database with no select or status makes a "Durum" status property and groups by it', async () => {
  const db = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Grupsuz', properties: [{ name: 'Not', type: 'rich_text' }] })).page.id;
  await apiIn(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'Birinci iş' }] });
  await owner.goto(`/p/${db}`);
  await expect(owner.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  const schema = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/databases/${db}/schema`));
  await owner.getByTestId('db-add-view').click();
  await owner.getByRole('dialog', { name: 'Görünüm ekle' }).locator('[data-testid="db-add-view-type"][data-type="board"]').click();
  expect((await schema).status()).toBe(200);
  // Grouped at once, by the new status's options; the row is in the first one (its default).
  const heads = owner.getByTestId('board-column-head');
  await expect(heads.filter({ hasText: 'Başlanmadı' })).toBeVisible({ timeout: 10_000 });
  await expect(heads.filter({ hasText: 'Sürüyor' })).toBeVisible();
  await expect(heads.filter({ hasText: 'Tamamlandı' })).toBeVisible();
  await expect(owner.getByTestId('board-ungrouped')).toHaveCount(0);
  await expect(owner.getByTestId('board-card').filter({ hasText: 'Birinci iş' })).toBeVisible();
  const info = await apiIn<{ database: { schema: { properties: { id: string; name: string; type: string }[] }; views: { type: string; group_by: { property: string } | null }[] } }>(
    owner, 'GET', `/api/databases/${db}`,
  );
  const status = info.database.schema.properties.filter((p) => p.type === 'status');
  expect(status.map((p) => p.name)).toEqual(['Durum']);
  expect(info.database.views.find((v) => v.type === 'board')?.group_by?.property).toBe(status[0]!.id);

  // A second board finds that status and adds nothing.
  let patched = 0;
  const count = (r: { method(): string; url(): string }) => void (r.method() === 'PATCH' && r.url().endsWith(`/api/databases/${db}/schema`) && patched++);
  owner.on('request', count);
  const views = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/databases/${db}/views`) && r.ok());
  await owner.getByTestId('db-add-view').click();
  await owner.getByRole('dialog', { name: 'Görünüm ekle' }).locator('[data-testid="db-add-view-type"][data-type="board"]').click();
  await views;
  await expect(heads.filter({ hasText: 'Başlanmadı' })).toBeVisible();
  owner.off('request', count);
  expect(patched).toBe(0);
});
