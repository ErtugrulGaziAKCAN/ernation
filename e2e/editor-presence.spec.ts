import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 3 Task 11: who else is on the page (topbar avatars, an avatar at the block their cursor
// is in; a click scrolls there), find in page (⌘F), copy the page link (⌘L), back and forward
// (⌘[ / ⌘]), the parent page (⌘⇧U) and the light/dark switch (⌘⇧L). The owner and the member
// each in their own browser.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
let ownerId = '';
/** The command key as the page sees it (Playwright's desktop Chrome reports a Windows platform). */
let MOD = 'Control';

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const presenceOf = (page: Page) => page.getByTestId('topbar').getByTestId('presence');
const findBar = (page: Page) => page.getByTestId('find-bar');
/** The block (`.bn-block-outer`) whose own content shows `text`. */
const blockWithText = (page: Page, text: string) =>
  bodyOf(page).locator('.bn-block-outer', { has: page.locator(`> .bn-block > .bn-block-content:has-text("${text}")`) });

async function newPage(title: string, parent?: string): Promise<string> {
  const p = parent ? { kind: 'page', id: parent } : { kind: 'teamspace', id: ts };
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: p, title })).page.id;
}

async function write(id: string, markdown: string) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
}

async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

/** The caret at the end of the block showing `text`. */
async function caretAtEnd(page: Page, text: string) {
  await blockWithText(page, text).locator('.bn-inline-content').first().click();
  await page.keyboard.press(MOD === 'Meta' ? 'Meta+ArrowRight' : 'End');
}

const highlights = (page: Page) =>
  page.evaluate(() => ({
    all: CSS.highlights.get('ern-find')?.size ?? 0,
    current: [...(CSS.highlights.get('ern-find-current') ?? [])].map((r) => r.toString()),
  }));

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  MOD = (await owner.evaluate(() => /mac/i.test(navigator.platform))) ? 'Meta' : 'Control';
  ownerId = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Varlık Ekibi ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test("the other person's avatar shows in the topbar and at their block; a click scrolls there", async () => {
  const id = await newPage('Birlikte bakış');
  await write(id, Array.from({ length: 60 }, (_, i) => `Satır ${i + 1}`).join('\n\n'));
  await open(owner, id);
  await open(member, id);

  // The member is viewing; the owner sees them, never themself.
  const avatar = presenceOf(owner).getByRole('button', { name: 'Üye Kişi bakıyor' });
  await expect(avatar).toBeVisible();
  await expect(avatar).toHaveAttribute('title', 'Üye Kişi bakıyor');
  // The member has not clicked into the page: no cursor to go to, and a click says so.
  await avatar.click();
  await expect(owner.getByText('Üye Kişi bu sayfada ama imleci görünmüyor', { exact: true })).toBeVisible();
  await expect(presenceOf(owner).getByRole('button')).toHaveCount(1);
  await expect(presenceOf(member).getByRole('button', { name: 'Sahip Kişi bakıyor' })).toBeVisible();
  // The same person in a second tab is still one avatar.
  const second = await memberCtx.newPage();
  watch(second, 'member');
  await open(second, id);
  await owner.waitForTimeout(500);
  await expect(presenceOf(owner).getByRole('button')).toHaveCount(1);
  await second.close();

  // The member edits the last line: "editing", and their avatar sits at that block's right edge.
  await caretAtEnd(member, 'Satır 60');
  await member.keyboard.type(' düzenlendi');
  const editing = presenceOf(owner).getByRole('button', { name: 'Üye Kişi düzenliyor' });
  await expect(editing).toBeVisible();
  const target = blockWithText(owner, 'Satır 60 düzenlendi');
  const marker = owner.getByTestId('block-presence').getByRole('img', { name: 'Üye Kişi düzenliyor' });
  await expect(marker).toHaveCount(1);
  await expect(target).not.toBeInViewport();
  const at = await owner.evaluate(() => {
    const layer = document.querySelector('[data-testid="block-presence"]')!;
    const mark = layer.querySelector('[role="img"]')!.getBoundingClientRect();
    // Its text holds the member's cursor label too.
    const block = [...document.querySelectorAll('[data-testid="editor-body"] .bn-block-content')].find((b) => b.textContent!.startsWith('Satır 60 düzenlendi'))!;
    const box = block.getBoundingClientRect();
    const text = block.querySelector('.bn-inline-content')!.getBoundingClientRect();
    return { layer: getComputedStyle(layer).pointerEvents, markTop: mark.top, markLeft: mark.left, boxTop: box.top, boxBottom: box.bottom, textRight: text.right };
  });
  // Beside the block, not over its text, and the layer lets clicks and drags through.
  expect(at.layer).toBe('none');
  expect(at.markTop).toBeGreaterThanOrEqual(at.boxTop - 4);
  expect(at.markTop).toBeLessThan(at.boxBottom);
  expect(at.markLeft).toBeGreaterThanOrEqual(at.textRight);

  // Keyboard: the avatar is a button in the tab order; Enter (like a click) scrolls to the cursor's block and flashes it.
  await editing.focus();
  await expect(editing).toBeFocused();
  await owner.keyboard.press('Enter');
  await expect(target).toBeInViewport();
  await expect(target).toHaveClass(/ern-flash/);
  await expect(blockWithText(owner, 'Satır 1').first()).not.toBeInViewport();
});

test('⌘F finds and steps through matches', async () => {
  const id = await newPage('Meyveler');
  await write(id, ['Elma ağacı.', 'Kırmızı **el**ma ve yeşil ELMA.', 'Armut.'].join('\n\n'));
  await open(owner, id);
  await open(member, id);
  await caretAtEnd(owner, 'Armut.');
  await owner.keyboard.press(`${MOD}+f`);
  const input = findBar(owner).getByRole('searchbox', { name: 'Sayfada bul' });
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('placeholder', 'Sayfada bul');
  await owner.keyboard.type('elma');
  const counter = findBar(owner).getByTestId('find-count');
  await expect(counter).toHaveText('1/3');
  await expect.poll(() => highlights(owner)).toEqual({ all: 3, current: ['Elma'] });
  await owner.keyboard.press('Enter');
  await expect(counter).toHaveText('2/3');
  // Across the bold mark: one match.
  await expect.poll(async () => (await highlights(owner)).current).toEqual(['elma']);
  await owner.keyboard.press('Enter');
  await expect(counter).toHaveText('3/3');
  await owner.keyboard.press('Enter');
  await expect(counter).toHaveText('1/3');
  await owner.keyboard.press('Shift+Enter');
  await expect(counter).toHaveText('3/3');
  await findBar(owner).getByRole('button', { name: 'Önceki' }).click();
  await expect(counter).toHaveText('2/3');
  await findBar(owner).getByRole('button', { name: 'Sonraki' }).click();
  await expect(counter).toHaveText('3/3');

  // The page changes while the bar is open: the count follows.
  await caretAtEnd(member, 'Armut.');
  await member.keyboard.type(' Bir elma daha.');
  await expect(counter).toHaveText('3/4');
  await expect.poll(async () => (await highlights(owner)).all).toBe(4);

  // The page is never rewritten for the highlights (no spans around matches).
  expect(await bodyOf(owner).locator('mark, .ern-find').count()).toBe(0);

  await input.fill('kayısı');
  await expect(counter).toHaveText('Sonuç yok');
  await expect.poll(() => highlights(owner)).toEqual({ all: 0, current: [] });
  await input.fill('elma');
  await expect(counter).toHaveText('1/4');
  // ⌘F again selects the query; Esc closes and clears the highlights.
  await caretAtEnd(owner, 'Elma ağacı.');
  await owner.keyboard.press(`${MOD}+f`);
  await expect(input).toBeFocused();
  expect(await input.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 4]);
  await owner.keyboard.press('Escape');
  await expect(findBar(owner)).toHaveCount(0);
  await expect.poll(() => highlights(owner)).toEqual({ all: 0, current: [] });

  // Outside a page (a new tab shows the home view) ⌘F is the browser's own.
  await owner.keyboard.press(`${MOD}+t`);
  await expect(owner).toHaveURL(/\/$/);
  await expect(owner.getByTestId('page-view')).toHaveCount(0);
  const prevented = await owner.evaluate((mod) => {
    let seen: boolean | null = null;
    window.addEventListener('keydown', (e) => void (seen = e.defaultPrevented), { once: true });
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', metaKey: mod === 'Meta', ctrlKey: mod === 'Control', bubbles: true, cancelable: true }));
    return seen;
  }, MOD);
  expect(prevented).toBe(false);
  await expect(findBar(owner)).toHaveCount(0);
  await owner.keyboard.press(`${MOD}+w`);
});

test('⌘L copies the page link', async () => {
  const id = await newPage('Bağlantı sayfası');
  await write(id, ['Düz satır', '```text', 'const kod = 1;', '```'].join('\n'));
  await open(owner, id);
  const link = `${new URL(owner.url()).origin}/p/${id}`;
  const clipboard = () => owner.evaluate(() => navigator.clipboard.readText());

  await caretAtEnd(owner, 'Düz satır');
  await owner.evaluate(() => navigator.clipboard.writeText('boş'));
  await owner.keyboard.press(`${MOD}+l`);
  await expect(owner.getByText('Bağlantı kopyalandı', { exact: true })).toBeVisible();
  expect(await clipboard()).toBe(link);

  // From inside a code block too.
  await owner.evaluate(() => navigator.clipboard.writeText('boş'));
  await bodyOf(owner).locator('.bn-block-content[data-content-type="codeBlock"] code').click();
  await owner.keyboard.press(`${MOD}+l`);
  await expect.poll(clipboard).toBe(link);
  // The key typed nothing into the code.
  await expect(bodyOf(owner).locator('.bn-block-content[data-content-type="codeBlock"] code')).toHaveText('const kod = 1;');
});

test('with a dialog open the shell keys stay off', async () => {
  const first = await newPage('Pencere arkası');
  const second = await newPage('Pencere önü', first);
  await open(owner, second);
  await owner.getByTestId('topbar').getByRole('button', { name: 'Pencere arkası' }).click();
  await expect(owner).toHaveURL(new RegExp(`/p/${first}$`));
  // Ayarlar is a modal dialog: ⌘F and ⌘[ leave the page behind it alone, and the focus stays in it.
  await owner.getByTestId('sidebar').getByRole('button', { name: /^Ayarlar/ }).click();
  const dialog = owner.getByRole('dialog', { name: 'Ayarlar' });
  await expect(dialog).toBeVisible();
  await owner.keyboard.press(`${MOD}+f`);
  await owner.waitForTimeout(300);
  await expect(findBar(owner)).toHaveCount(0);
  expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
  await owner.keyboard.press(`${MOD}+BracketLeft`);
  await owner.waitForTimeout(300);
  await expect(owner).toHaveURL(new RegExp(`/p/${first}$`));
  await expect(dialog).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('AltGr+8 and AltGr+9 type "[" and "]" on Windows: no back or forward, and "[[" opens the page-link menu', async ({ browser }) => {
  const first = await newPage('AltGr arkası');
  const second = await newPage('AltGr önü', first);
  // A Windows browser (Ctrl is the command key; AltGr arrives as Ctrl+Alt), signed in as the owner.
  const ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 }, storageState: await ownerCtx.storageState() });
  await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'Win32' }));
  const win = await ctx.newPage();
  watch(win, 'owner');
  await open(win, second);
  await win.getByTestId('topbar').getByRole('button', { name: 'AltGr arkası' }).click();
  await expect(win).toHaveURL(new RegExp(`/p/${first}$`));
  await expect(editorOf(win)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await bodyOf(win).locator('.bn-inline-content').first().click();
  const prevented = await win.evaluate(() =>
    (['[', ']', '['] as const).map((key, i) => {
      const e = new KeyboardEvent('keydown', { key, code: i === 1 ? 'Digit9' : 'Digit8', ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(e);
      return e.defaultPrevented;
    }),
  );
  expect(prevented).toEqual([false, false, false]);
  await win.waitForTimeout(300);
  await expect(win).toHaveURL(new RegExp(`/p/${first}$`));
  // Ctrl+[ (no Alt) is still back there.
  await win.keyboard.press('Control+BracketLeft');
  await expect(win).toHaveURL(new RegExp(`/p/${second}$`));
  await expect(editorOf(win)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await bodyOf(win).locator('.bn-inline-content').first().click();
  await win.keyboard.type('[[AltGr');
  await expect(win.getByTestId('suggestion-menu').getByRole('group', { name: 'Sayfaya bağlantı' })).toBeVisible();
  await win.keyboard.press('Escape');
  await ctx.close();
});

test('⌘[ and ⌘] go back and forward between pages', async () => {
  const first = await newPage('İlk durak');
  const second = await newPage('İkinci durak', first);
  await open(owner, second);
  // The breadcrumb opens the first page: one step in the app's history.
  await owner.getByTestId('topbar').getByRole('button', { name: 'İlk durak' }).click();
  await expect(owner).toHaveURL(new RegExp(`/p/${first}$`));
  await expect(owner.getByTestId('page-title')).toHaveText('İlk durak');
  await owner.keyboard.press(`${MOD}+BracketLeft`);
  await expect(owner).toHaveURL(new RegExp(`/p/${second}$`));
  await expect(owner.getByTestId('page-title')).toHaveText('İkinci durak');
  await owner.keyboard.press(`${MOD}+BracketRight`);
  await expect(owner).toHaveURL(new RegExp(`/p/${first}$`));
  await expect(owner.getByTestId('page-title')).toHaveText('İlk durak');
  await owner.keyboard.press(`${MOD}+BracketLeft`);
  await expect(owner).toHaveURL(new RegExp(`/p/${second}$`));
  // At the start of the app's history, back stays in the app.
  await owner.keyboard.press(`${MOD}+BracketLeft`);
  await owner.waitForTimeout(300);
  await expect(owner).toHaveURL(new RegExp(`/p/${second}$`));
  await expect(owner.getByTestId('page-title')).toHaveText('İkinci durak');
});

test('⌘⇧U opens the parent', async () => {
  const parent = await newPage('Üst sayfa');
  const child = await newPage('Alt sayfa', parent);
  await open(owner, child);
  await bodyOf(owner).click();
  await owner.keyboard.press(`${MOD}+Shift+KeyU`);
  await expect(owner).toHaveURL(new RegExp(`/p/${parent}$`));
  await expect(owner.getByTestId('page-title')).toHaveText('Üst sayfa');
  // A page at the top of its teamspace has no parent page: nothing happens.
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await owner.keyboard.press(`${MOD}+Shift+KeyU`);
  await owner.waitForTimeout(300);
  await expect(owner).toHaveURL(new RegExp(`/p/${parent}$`));
});

test('⌘⇧L toggles the theme', async () => {
  const id = await newPage('Tema sayfası');
  await open(owner, id);
  const theme = () => owner.evaluate(() => document.documentElement.dataset.theme);
  const saved = async () => (await apiIn<{ user: { prefs: { theme?: string } } }>(owner, 'GET', '/auth/me')).user.prefs.theme;
  const before = await theme();
  const other = before === 'dark' ? 'light' : 'dark';
  await owner.keyboard.press(`${MOD}+Shift+KeyL`);
  await expect.poll(theme).toBe(other);
  await expect.poll(saved).toBe(other);
  await owner.keyboard.press(`${MOD}+Shift+KeyL`);
  await expect.poll(theme).toBe(before);
  await expect.poll(saved).toBe(before);
  // Back to following the system, as the other specs expect.
  await apiIn(owner, 'PATCH', `/api/users/${ownerId}`, { prefs: { theme: null } });
  await owner.evaluate(() => localStorage.removeItem('ern.theme'));
});
