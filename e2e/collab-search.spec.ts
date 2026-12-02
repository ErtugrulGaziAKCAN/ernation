import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi, titleBox } from './helpers';

// Plan 6 Task 2: the quick find. ⌘K / ⌘P open it anywhere (also while typing in the editor; ⌘K
// with selected text stays the editor's link box); with nothing typed it lists the recent pages;
// typing searches titles, bodies and row values (Task 1's POST /api/search); the filters "Yalnız
// başlıklar" and "İçinde" and the sorts narrow and order the answer; Enter opens in this tab,
// ⌘Enter in a new one. The member never finds the owner's private page. The tab "+" opens it in
// its new-tab mode (the former tab picker of shell.spec.ts), and in the desktop app ⌘T does too.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
const ids: Record<string, string> = {};

const dialogOf = (page: Page, name = 'Ara') => page.getByRole('dialog', { name });
/** The result row whose title is exactly `title`. */
const option = (dialog: Locator, title: string) => dialog.getByRole('option').filter({ has: dialog.page().locator('.search-item-title', { hasText: new RegExp(`^${title}$`) }) });
const titlesIn = (dialog: Locator) => dialog.locator('[role="option"] .search-item-title').allTextContents();
const tabs = (page: Page) => page.getByTestId('tab');

async function newPage(title: string, parent: { kind: 'teamspace' | 'private' | 'page'; id: string } = { kind: 'teamspace', id: ts }): Promise<string> {
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent, title })).page.id;
  ids[title] = id;
  return id;
}
/** Until the server's search finds `title` for `q` (a body is indexed when its room writes it back, within a second here). */
async function indexed(who: Page, q: string, title: string) {
  await expect
    .poll(async () => (await apiIn<{ results: { title: string }[] }>(who, 'POST', '/api/search', { q })).results.map((r) => r.title), { timeout: 20_000 })
    .toContain(title);
}
/** Moves the selection with ↓ to the row titled `title`. */
async function arrowTo(page: Page, dialog: Locator, title: string) {
  await expect(option(dialog, title)).toHaveCount(1);
  for (let i = 0; i < 30; i++) {
    if ((await option(dialog, title).getAttribute('aria-selected')) === 'true') return;
    await page.keyboard.press('ArrowDown');
  }
  throw new Error(`never selected ${title}`);
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Arama Ekibi ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
  const me = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const write = (id: string, markdown: string) => apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
  await write(await newPage('Toplantı notları'), 'Bu toplantıda bütçe kararı alındı.');
  await write(await newPage('Yazma denemesi'), 'Yazma satırı burada duruyor.');
  await write(await newPage('Gizli plan', { kind: 'private', id: me }), 'Bütçe kararı gizli ayrıntı içeriyor.');
  const root = await newPage('Kök sayfa');
  await newPage('Budama alt', { kind: 'page', id: root });
  await newPage('Budama dış');
  for (const n of [1, 2, 3]) await newPage(`Sıra elma ${n}`);
  await indexed(owner, 'butce karari', 'Toplantı notları');
  await indexed(owner, 'butce karari', 'Gizli plan');
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('⌘K opens the dialog with recent pages; typing "butce karari" finds "Toplantı notları" by its body; Enter opens it', async () => {
  await owner.goto(`/p/${ids['Budama dış']}`);
  await expect(titleBox(owner)).toHaveText('Budama dış');
  await owner.keyboard.press('ControlOrMeta+k');
  const dialog = dialogOf(owner);
  await expect(dialog.getByText('Son açılanlar')).toBeVisible();
  await expect(dialog.getByRole('combobox')).toBeFocused();
  await expect(dialog.locator('[role="option"] .search-item-title').first()).toHaveText('Budama dış');
  await owner.keyboard.type('butce karari');
  const hit = option(dialog, 'Toplantı notları');
  await expect(hit.locator('.search-item-snippet')).toContainText('bütçe kararı');
  await expect(hit.locator('.search-item-snippet strong').first()).toHaveText('bütçe');
  await expect(hit.locator('.search-item-path')).toHaveText(/^Arama Ekibi/);
  await arrowTo(owner, dialog, 'Toplantı notları');
  await owner.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(titleBox(owner)).toHaveText('Toplantı notları');
  // ⌘K again closes it.
  await owner.keyboard.press('ControlOrMeta+k');
  await expect(dialog).toBeVisible();
  await owner.keyboard.press('ControlOrMeta+k');
  await expect(dialog).toHaveCount(0);
});

test('⌘P works while typing in the editor; ⌘K with selected text opens the link box and not the dialog', async () => {
  await owner.goto(`/p/${ids['Yazma denemesi']}`);
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  const line = owner.getByTestId('editor-body').locator('.bn-inline-content').first();
  await line.click();
  // The caret at the line's end, so the typing leaves the words below whole.
  await line.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(r);
  });
  await owner.keyboard.type(' Ek');
  await expect(line).toHaveText(/duruyor\. ?Ek$/);
  await owner.keyboard.press('ControlOrMeta+p');
  const dialog = dialogOf(owner);
  await expect(dialog.getByRole('combobox')).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  // Text selected in the editor: ⌘K is the link box.
  await line.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf('burada');
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + 'burada'.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      return;
    }
  });
  await expect.poll(() => owner.evaluate(() => getSelection()?.toString())).toBe('burada');
  await owner.keyboard.press('ControlOrMeta+k');
  await expect(owner.getByRole('dialog', { name: 'Bağlantı' })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await owner.keyboard.press('Escape');
  await expect(owner.getByRole('dialog', { name: 'Bağlantı' })).toHaveCount(0);
  // A fresh load: the editor's selection would keep ⌘K the link key in the next tests.
  await owner.reload();
  await expect(owner.getByTestId('sidebar')).toBeVisible();
});

test('Yalnız başlıklar hides the body hit', async () => {
  await owner.keyboard.press('ControlOrMeta+k');
  const dialog = dialogOf(owner);
  await owner.keyboard.type('butce karari');
  await expect(option(dialog, 'Toplantı notları')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Yalnız başlıklar' }).click();
  await expect(dialog.getByRole('button', { name: 'Yalnız başlıklar' })).toHaveAttribute('aria-pressed', 'true');
  await expect(option(dialog, 'Toplantı notları')).toHaveCount(0);
  await expect(dialog.getByText('Sonuç yok')).toBeVisible();
  await dialog.getByRole('button', { name: 'Filtreleri temizle' }).click();
  await expect(option(dialog, 'Toplantı notları')).toHaveCount(1);
  await owner.keyboard.press('Escape');
});

test('İçinde limits results to a page and its sub-pages', async () => {
  await owner.keyboard.press('ControlOrMeta+k');
  const dialog = dialogOf(owner);
  await owner.keyboard.type('budama');
  await expect(option(dialog, 'Budama alt')).toHaveCount(1);
  await expect(option(dialog, 'Budama dış')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'İçinde', exact: true }).click();
  const picker = owner.getByRole('dialog', { name: 'İçinde' });
  await picker.getByRole('combobox').fill('kök sayfa');
  await picker.getByRole('option', { name: 'Kök sayfa' }).click();
  const chips = dialog.getByTestId('search-in-page');
  await expect(chips).toHaveText(['Kök sayfa']);
  await expect(option(dialog, 'Budama dış')).toHaveCount(0);
  await expect(option(dialog, 'Budama alt')).toHaveCount(1);
  await expect(option(dialog, 'Budama alt').locator('.search-item-path')).toHaveText(/Kök sayfa$/);
  // A second page widens it (up to 5); each chip removes its own page.
  await dialog.getByRole('button', { name: 'İçinde', exact: true }).click();
  await picker.getByRole('combobox').fill('budama dış');
  await picker.getByRole('option', { name: 'Budama dış' }).click();
  await expect(chips).toHaveText(['Kök sayfa', 'Budama dış']);
  await expect(option(dialog, 'Budama dış')).toHaveCount(1);
  await expect(option(dialog, 'Budama alt')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Kök sayfa filtresini kaldır' }).click();
  await expect(chips).toHaveText(['Budama dış']);
  await expect(option(dialog, 'Budama alt')).toHaveCount(0);
  await expect(option(dialog, 'Budama dış')).toHaveCount(1);
  await owner.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('sorting by Oluşturulma: en eski reverses the order', async () => {
  await owner.keyboard.press('ControlOrMeta+k');
  const dialog = dialogOf(owner);
  await owner.keyboard.type('sira elma');
  await expect(dialog.getByRole('option')).toHaveCount(3);
  const sortBy = async (name: string) => {
    await dialog.locator('.search-filters button[aria-haspopup="menu"]').last().click();
    await owner.getByRole('menu', { name: 'Sırala' }).getByRole('menuitemradio', { name }).click();
  };
  await sortBy('Oluşturulma: en yeni');
  await expect.poll(() => titlesIn(dialog)).toEqual(['Sıra elma 3', 'Sıra elma 2', 'Sıra elma 1']);
  await sortBy('Oluşturulma: en eski');
  await expect.poll(() => titlesIn(dialog)).toEqual(['Sıra elma 1', 'Sıra elma 2', 'Sıra elma 3']);
  await expect(dialog.getByRole('button', { name: 'Oluşturulma: en eski' })).toBeVisible();
  await owner.keyboard.press('Escape');
});

test('⌘Enter opens the result in a new tab', async () => {
  const start = await tabs(owner).count();
  await owner.keyboard.press('ControlOrMeta+k');
  const dialog = dialogOf(owner);
  await owner.keyboard.type('sira elma 2');
  await arrowTo(owner, dialog, 'Sıra elma 2');
  await owner.keyboard.press('ControlOrMeta+Enter');
  await expect(dialog).toHaveCount(0);
  await expect(tabs(owner)).toHaveCount(start + 1);
  await expect(tabs(owner).filter({ hasText: 'Sıra elma 2' })).toHaveAttribute('aria-selected', 'true');
  await expect(titleBox(owner)).toHaveText('Sıra elma 2');
});

test('the member does not find the owner\'s "Gizli plan" and sees no snippet of it', async () => {
  await member.goto('/');
  await expect(member.getByTestId('sidebar')).toBeVisible();
  const answer = await apiIn<{ results: { title: string; snippet: string | null }[] }>(member, 'POST', '/api/search', { q: 'butce karari' });
  expect(answer.results.map((r) => r.title)).toContain('Toplantı notları');
  expect(JSON.stringify(answer)).not.toContain('Gizli');
  await member.keyboard.press('ControlOrMeta+k');
  const dialog = dialogOf(member);
  await member.keyboard.type('butce karari');
  await expect(option(dialog, 'Toplantı notları')).toHaveCount(1);
  await expect(dialog).not.toContainText('Gizli plan');
  await expect(dialog).not.toContainText('gizli ayrıntı');
  await member.keyboard.press('Escape');
});

test('⌘K and ⌘P open the search over the center peek and over Ayarlar; Escape closes the search alone; a pick closes them', async () => {
  const made = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Arama tablosu', properties: [] });
  const db = made.page.id;
  const views = (await apiIn<{ database: { views: { id: string }[] } }>(owner, 'GET', `/api/databases/${db}`)).database.views;
  await apiIn(owner, 'PATCH', `/api/databases/${db}/views`, { ops: [{ op: 'update', id: views[0]!.id, patch: { open_in: 'center' } }] });
  const [row] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'Önizlenen satır' }, { title: 'İkinci satır' }] })).rows;
  const search = dialogOf(owner);

  // The center peek (aria-modal).
  await owner.goto(`/p/${db}?peek=${row!.id}`);
  const peek = owner.getByTestId('peek');
  await expect(peek).toHaveAttribute('data-mode', 'center');
  await expect(peek.getByTestId('page-title')).toHaveText('Önizlenen satır');
  await owner.keyboard.press('ControlOrMeta+k');
  await expect(search.getByRole('combobox')).toBeFocused();
  // The peek's next-row chord does not move the row behind the search (N2).
  await owner.keyboard.press('ControlOrMeta+Shift+j');
  await expect(search).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(peek).toBeVisible();
  await expect(peek.getByTestId('page-title')).toHaveText('Önizlenen satır');
  await owner.keyboard.press('ControlOrMeta+k');
  await owner.keyboard.type('budama alt');
  await arrowTo(owner, search, 'Budama alt');
  await owner.keyboard.press('Enter');
  await expect(search).toHaveCount(0);
  await expect(peek).toHaveCount(0);
  await expect(titleBox(owner)).toHaveText('Budama alt');

  // Ayarlar (a modal window).
  await owner.getByTestId('sidebar').getByRole('button', { name: /^Ayarlar/ }).click();
  const settings = owner.getByRole('dialog', { name: 'Ayarlar' });
  await expect(settings).toBeVisible();
  await owner.keyboard.press('ControlOrMeta+p');
  await expect(search.getByRole('combobox')).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(settings).toBeVisible();
  await owner.keyboard.press('ControlOrMeta+p');
  await owner.keyboard.type('budama dış');
  await arrowTo(owner, search, 'Budama dış');
  await owner.keyboard.press('Enter');
  await expect(search).toHaveCount(0);
  await expect(settings).toHaveCount(0);
  await expect(titleBox(owner)).toHaveText('Budama dış');
});

test('the sidebar "Ara" row opens the dialog', async () => {
  await owner.getByTestId('sidebar').getByRole('button', { name: 'Ara', exact: true }).click();
  const dialog = dialogOf(owner);
  await expect(dialog.getByRole('combobox')).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('the tab "+" opens the dialog; Enter opens the pick in the new tab', async () => {
  const add = owner.locator('.tab-strip').getByRole('button', { name: 'Yeni sekme' });
  const picker = dialogOf(owner, 'Yeni sekmede açılacak sayfa');
  const start = await tabs(owner).count();

  // Empty search: the recent pages, the latest first; Escape opens nothing.
  await add.click();
  await expect(picker.getByText('Son açılanlar')).toBeVisible();
  await expect(picker.getByRole('combobox')).toBeFocused();
  await expect(picker.locator('[role="option"] .search-item-title').first()).toHaveText('Budama dış');
  await owner.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(tabs(owner)).toHaveCount(start);

  // Search, ↓ to the page, Enter: a new tab shows it.
  await add.click();
  await owner.keyboard.type('BUDAMA');
  await expect.poll(async () => (await titlesIn(picker)).sort()).toEqual(['Budama alt', 'Budama dış']);
  await arrowTo(owner, picker, 'Budama alt');
  await owner.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(tabs(owner)).toHaveCount(start + 1);
  await expect(tabs(owner).filter({ hasText: 'Budama alt' })).toHaveAttribute('aria-selected', 'true');
  await expect(titleBox(owner)).toHaveText('Budama alt');

  // The member's picker never lists a page they cannot see (the owner's private page).
  await member.locator('.tab-strip').getByRole('button', { name: 'Yeni sekme' }).click();
  const theirs = dialogOf(member, 'Yeni sekmede açılacak sayfa');
  await member.keyboard.type('Gizli plan');
  await expect(theirs.getByText('Sonuç yok')).toBeVisible();
  await expect(theirs.getByRole('option')).toHaveCount(0);
  await member.keyboard.press('Escape');
});

test('with window.ernationDesktop stubbed (addInitScript), ⌘T opens a new tab with the dialog open', async ({ browser }) => {
  const ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const desk = await ctx.newPage();
  watch(desk, 'owner');
  await desk.addInitScript(() => {
    (window as unknown as { ernationDesktop: unknown }).ernationDesktop = {
      version: '0.1.0',
      platform: 'darwin',
      leaveGuard: true,
      onUpdate: () => () => {},
      installUpdate: async () => null,
      checkUpdate: async () => null,
    };
  });
  await signInViaUi(desk, OWNER);
  const start = await tabs(desk).count();
  const picker = dialogOf(desk, 'Yeni sekmede açılacak sayfa');

  // Escape leaves the empty tab.
  await desk.keyboard.press('ControlOrMeta+t');
  await expect(picker.getByRole('combobox')).toBeFocused();
  await expect(tabs(desk)).toHaveCount(start + 1);
  await desk.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(tabs(desk)).toHaveCount(start + 1);
  await expect(desk.getByTestId('home-view')).toBeVisible();

  // A pick opens in that new tab.
  await desk.keyboard.press('ControlOrMeta+t');
  await desk.keyboard.type('sira elma 3');
  await arrowTo(desk, picker, 'Sıra elma 3');
  await desk.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(tabs(desk)).toHaveCount(start + 2);
  await expect(tabs(desk).filter({ hasText: 'Sıra elma 3' })).toHaveAttribute('aria-selected', 'true');
  await expect(titleBox(desk)).toHaveText('Sıra elma 3');
  await ctx.close();
});
