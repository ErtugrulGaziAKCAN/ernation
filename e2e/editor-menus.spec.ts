import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, comeBack, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 3 Task 7: the editor's menus, toolbar, mentions, paste and shortcuts (parity 2.7, 2.8).
// Pages are seeded through the content API and edited by the owner (and the member for the
// live checks): the slash menu inserts blocks and acts on them, the block menu turns, colours,
// duplicates, deletes, links, moves and makes pages, Alt-drag copies, markdown shortcuts and
// inline marks, the toolbar and its colour, mentions, markdown and address paste, undo of
// one's own edits only, block selection, nesting, moving and toggles.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';

const mac = process.platform === 'darwin';
/**
 * The editor's command key as the page sees it: Playwright's desktop Chrome reports a Windows
 * platform, so ⌘-shortcuts are Ctrl there (set in beforeAll from navigator.platform).
 */
let MOD = 'Control';
let pageMac = false;
const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const blockEl = (page: Page, type: string) => bodyOf(page).locator(`.bn-block-content[data-content-type="${type}"]`);
/** The block (its `.bn-block-outer`) whose own content shows `text`. */
const blockWithText = (page: Page, text: string) =>
  bodyOf(page).locator('.bn-block-outer', {
    has: page.locator(
      `> .bn-block > .bn-block-content:has-text("${text}"), > .bn-block > .react-renderer > .bn-block-content:has-text("${text}"), > .bn-block > .bn-toggle-wrapper > .bn-toggle-slot > .bn-block-content:has-text("${text}")`,
    ),
  });
const menu = (page: Page) => page.getByTestId('suggestion-menu');

async function newPage(title: string, parent?: string): Promise<string> {
  const p = parent ? { kind: 'page', id: parent } : { kind: 'teamspace', id: ts };
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: p, title })).page.id;
}

async function write(id: string, markdown: string) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
}

type Block = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: Block[] };
async function blocksOf(id: string): Promise<Block[]> {
  return JSON.parse((await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content?format=json`)).content) as Block[];
}
const textOf = (b: Block): string =>
  Array.isArray(b.content) ? (b.content as { type: string; text?: string; content?: unknown; props?: { label?: string } }[]).map((c) => c.text ?? (c.type === 'link' ? textOf({ ...b, content: c.content }) : '')).join('') : '';

async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

/** Puts the caret at the end of the block showing `text`. */
async function caretAtEnd(page: Page, text: string) {
  // On the text itself, then to the line's end (End only scrolls on a Mac).
  await blockWithText(page, text).locator('.bn-inline-content').first().click();
  await page.keyboard.press(mac ? 'Meta+ArrowRight' : 'End');
}

/** Selects `word` in the block showing `block` (a DOM range the editor reads, as a mouse selection would). */
async function selectWord(page: Page, block: string, word: string) {
  const line = blockWithText(page, block).locator('.bn-inline-content').first();
  await line.click();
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
    throw new Error(`no "${w}"`);
  }, word);
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(word);
}

/** Opens the handle menu of a block. */
async function handleMenu(page: Page, text: string) {
  const target = blockWithText(page, text);
  // In view first: scrolling hides the side menu.
  await target.scrollIntoViewIfNeeded();
  await target.locator('.bn-block-content').first().hover();
  const handle = page.locator('.bn-side-menu .ern-side-handle');
  await expect(handle).toBeVisible();
  await handle.click();
  const m = page.getByRole('dialog', { name: 'Blok menüsü' });
  await expect(m).toBeVisible();
  return m;
}

/** A paste of `data` (type → text) into the editor, as the browser sends it. */
async function paste(page: Page, data: Record<string, string>) {
  await bodyOf(page).evaluate((el, d) => {
    const dt = new DataTransfer();
    for (const [k, v] of Object.entries(d)) dt.setData(k, v);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, data);
}

/** Types "/" + query in the current line and picks the first match. */
async function slash(page: Page, query: string, expectTitle?: string) {
  await page.keyboard.type('/');
  await expect(menu(page)).toBeVisible();
  await page.keyboard.type(query);
  if (expectTitle) await expect(menu(page).getByRole('option').first()).toContainText(expectTitle);
  else await expect(menu(page).getByRole('option').first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(menu(page)).toBeHidden();
}

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  pageMac = await owner.evaluate(() => /mac/i.test(navigator.platform));
  MOD = pageMac ? 'Meta' : 'Control';
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Menü Ekibi ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('slash menu inserts each basic block', async () => {
  const id = await newPage('Slash bloklar');
  await write(id, 'Başlangıç');
  await open(owner, id);
  await caretAtEnd(owner, 'Başlangıç');
  // Grouped list with headings for an empty query.
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('/');
  await expect(menu(owner)).toBeVisible();
  await expect(menu(owner).getByRole('group', { name: 'Temel bloklar' })).toBeVisible();
  await expect(menu(owner).getByRole('group', { name: 'Renkler' })).toBeAttached();
  await owner.keyboard.type('zzqq');
  await expect(menu(owner)).toContainText('Sonuç yok');
  await owner.keyboard.press('Escape');
  for (let i = 0; i < 5; i++) await owner.keyboard.press('Backspace');

  const withText: [string, string, string][] = [
    ['Metin', 'Metin', 'paragraph'],
    ['Başlık 1', 'Başlık 1', 'heading'],
    ['Başlık 2', 'Başlık 2', 'heading'],
    ['Başlık 3', 'Başlık 3', 'heading'],
    ['açılır başlık 1', 'Açılır başlık 1', 'heading'],
    ['Yapılacaklar', 'Yapılacaklar listesi', 'checkListItem'],
    ['madde', 'Madde işaretli liste', 'bulletListItem'],
    ['numaralı', 'Numaralı liste', 'numberedListItem'],
    ['açılır liste', 'Açılır liste', 'toggleListItem'],
    ['alıntı', 'Alıntı', 'quote'],
    ['callout', 'Callout', 'callout'],
  ];
  for (const [q, title, type] of withText) {
    await slash(owner, q, title);
    await owner.keyboard.type(`${title} satırı`);
    await expect(blockEl(owner, type).filter({ hasText: `${title} satırı` })).toBeVisible();
    await owner.keyboard.press('Enter');
  }
  await slash(owner, 'ayraç', 'Ayraç');
  await expect(blockEl(owner, 'divider')).toHaveCount(1);
  await owner.keyboard.type('/');
  await owner.keyboard.type('tablo');
  await expect(menu(owner).getByRole('option').first()).toContainText('Tablo');
  await owner.keyboard.press('Enter');
  await expect(blockEl(owner, 'table')).toHaveCount(1);

  const blocks = await (async () => {
    let out: Block[] = [];
    await expect.poll(async () => (out = await blocksOf(id)).filter((b) => b.type === 'table').length, { timeout: 10_000 }).toBe(1);
    return out;
  })();
  const types = blocks.map((b) => b.type);
  for (const [, , type] of withText) expect(types).toContain(type);
  expect(types).toContain('divider');
  const h = blocks.filter((b) => b.type === 'heading').map((b) => [b.props.level, b.props.isToggleable]);
  expect(h).toEqual([[1, false], [2, false], [3, false], [1, true]]);

  // Columns, "Sayfa" (a child page in place) and "Sayfaya bağlantı".
  await caretAtEnd(owner, 'Başlangıç');
  await owner.keyboard.press('Enter');
  await slash(owner, '2 sütun', '2 sütun');
  await expect(bodyOf(owner).locator('[data-node-type="column"]')).toHaveCount(2);
  await caretAtEnd(owner, 'Başlangıç');
  await owner.keyboard.press('Enter');
  await slash(owner, 'sayfa', 'Sayfa');
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(1);
  // The room appends no subpage block of its own (subpage_block: false): it shows once.
  await owner.waitForTimeout(1500);
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(1);
  // "/Sayfa" at the end of a line with text: the line and its text stay, the page goes after it.
  await caretAtEnd(owner, 'Başlangıç');
  await owner.keyboard.type(' metni');
  await slash(owner, 'sayfa', 'Sayfa');
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(2);
  await expect(blockWithText(owner, 'Başlangıç metni')).toHaveCount(1);
  await expect
    .poll(async () => {
      const b = await blocksOf(id);
      const i = b.findIndex((x) => textOf(x) === 'Başlangıç metni');
      return [i >= 0, b[i + 1]?.type];
    })
    .toEqual([true, 'subpage']);
  // ⌘Z takes our subpage back, and no copy from the room shows up later.
  await owner.keyboard.press(`${MOD}+z`);
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(1);
  await owner.waitForTimeout(1500);
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(1);
  await expect.poll(async () => (await blocksOf(id)).filter((b) => b.type === 'subpage').length).toBe(1);
  const target = await newPage('Bağlanacak sayfa');
  await caretAtEnd(owner, 'Başlangıç');
  await owner.keyboard.press('Enter');
  await slash(owner, 'sayfaya bağlantı', 'Sayfaya bağlantı');
  const picker = owner.getByRole('dialog', { name: 'Sayfaya bağlantı' });
  await picker.getByRole('combobox').fill('Bağlanacak');
  await picker.getByRole('option', { name: 'Bağlanacak sayfa' }).click();
  await expect(bodyOf(owner).getByTestId('page-link-block')).toContainText('Bağlanacak sayfa');
  await expect.poll(async () => (await blocksOf(id)).filter((b) => b.type === 'pageLink').map((b) => b.props.pageId)).toEqual([target]);
  await expect.poll(async () => (await blocksOf(id)).filter((b) => b.type === 'subpage').length).toBe(1);
});

test('/delete and /duplicate act on the current block', async () => {
  const id = await newPage('Slash eylemler');
  await write(id, ['Birinci', 'İkinci', 'Üçüncü'].join('\n\n'));
  await open(owner, id);
  await caretAtEnd(owner, 'İkinci');
  await slash(owner, 'çoğalt', 'Çoğalt');
  await expect(blockWithText(owner, 'İkinci')).toHaveCount(2);
  await caretAtEnd(owner, 'Üçüncü');
  await slash(owner, 'delete', 'Sil');
  await expect(blockWithText(owner, 'Üçüncü')).toHaveCount(0);
  await expect.poll(async () => (await blocksOf(id)).map(textOf)).toEqual(['Birinci', 'İkinci', 'İkinci']);
});

test('/red background colors the block', async () => {
  const id = await newPage('Slash renk');
  await write(id, ['Renkli satır', 'Kırmızı yazı'].join('\n\n'));
  await open(owner, id);
  await caretAtEnd(owner, 'Renkli satır');
  await owner.keyboard.type('/red');
  await expect(menu(owner).getByRole('option').nth(0)).toContainText('Kırmızı');
  await expect(menu(owner).getByRole('option').nth(1)).toContainText('Kırmızı arka plan');
  await owner.keyboard.type(' background');
  await owner.keyboard.press('Enter');
  await expect(blockEl(owner, 'paragraph').filter({ hasText: 'Renkli satır' })).toHaveAttribute('data-background-color', 'red');
  await caretAtEnd(owner, 'Kırmızı yazı');
  await slash(owner, 'kirmizi', 'Kırmızı');
  await expect(blockEl(owner, 'paragraph').filter({ hasText: 'Kırmızı yazı' })).toHaveAttribute('data-text-color', 'red');
  await expect.poll(async () => (await blocksOf(id)).map((b) => [b.props.backgroundColor, b.props.textColor])).toEqual([['red', 'default'], ['default', 'red']]);
});

test('block menu: turn into, color, duplicate, delete, copy link to block (the link scrolls to the block)', async () => {
  await ownerCtx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const id = await newPage('Blok menüsü');
  const filler = Array.from({ length: 30 }, (_, i) => `Dolgu ${i + 1}`);
  await write(id, ['Dönüşecek', 'Renklenecek', 'Çoğalacak', 'Silinecek', ...filler, 'En alttaki hedef'].join('\n\n'));
  await open(owner, id);

  let m = await handleMenu(owner, 'Dönüşecek');
  await expect(m.getByRole('textbox', { name: 'Eylem ara…' })).toBeFocused();
  await m.getByRole('menuitem', { name: 'Dönüştür' }).click();
  await owner.getByRole('menu', { name: 'Dönüştür' }).getByRole('menuitemradio', { name: 'Başlık 2', exact: true }).click();
  await expect(blockEl(owner, 'heading').filter({ hasText: 'Dönüşecek' })).toHaveAttribute('data-level', '2');
  await expect(bodyOf(owner)).toBeFocused();

  m = await handleMenu(owner, 'Renklenecek');
  await m.getByRole('menuitem', { name: 'Renk' }).click();
  await owner.getByRole('menu', { name: 'Renk' }).getByRole('menuitemradio', { name: 'Mavi', exact: true }).click();
  await expect(blockEl(owner, 'paragraph').filter({ hasText: 'Renklenecek' })).toHaveAttribute('data-text-color', 'blue');
  m = await handleMenu(owner, 'Renklenecek');
  await m.getByRole('menuitem', { name: 'Renk' }).press('ArrowRight');
  await owner.getByRole('menu', { name: 'Renk' }).getByRole('menuitemradio', { name: 'Sarı arka plan', exact: true }).click();
  await expect(blockEl(owner, 'paragraph').filter({ hasText: 'Renklenecek' })).toHaveAttribute('data-background-color', 'yellow');

  m = await handleMenu(owner, 'Çoğalacak');
  await m.getByRole('menuitem', { name: 'Çoğalt' }).click();
  await expect(blockWithText(owner, 'Çoğalacak')).toHaveCount(2);
  // After an action the caret is back in the text (the side menu is still shown under the pointer).
  await expect(bodyOf(owner)).toBeFocused();

  m = await handleMenu(owner, 'Silinecek');
  await m.getByRole('menuitem', { name: 'Sil' }).click();
  await expect(blockWithText(owner, 'Silinecek')).toHaveCount(0);

  // ⌘/ opens the same menu for the caret's block; its search finds actions.
  await caretAtEnd(owner, 'Dolgu 1');
  await owner.keyboard.press(`${MOD}+/`);
  m = owner.getByRole('dialog', { name: 'Blok menüsü' });
  await expect(m).toBeVisible();
  await owner.keyboard.type('alıntı');
  await expect(m.getByRole('menuitem', { name: /Alıntı/ })).toBeVisible();
  await owner.keyboard.press('Enter');
  await expect(blockEl(owner, 'quote').filter({ hasText: 'Dolgu 1' })).toBeVisible();

  // "Bloğa bağlantı kopyala": the address ends in #b-<block id>; opening it scrolls there and flashes it.
  m = await handleMenu(owner, 'En alttaki hedef');
  await m.getByRole('menuitem', { name: 'Bloğa bağlantı kopyala' }).click();
  await expect(owner.getByText('Bloğa bağlantı kopyalandı.')).toBeVisible();
  const link = await owner.evaluate(() => navigator.clipboard.readText());
  const blockId = await blockWithText(owner, 'En alttaki hedef').getAttribute('data-id');
  expect(link).toBe(`${new URL(owner.url()).origin}/p/${id}#b-${blockId}`);
  await owner.goto('/');
  await owner.goto(new URL(link).pathname + new URL(link).hash);
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  const target = blockWithText(owner, 'En alttaki hedef');
  await expect(target).toHaveClass(/ern-flash/);
  await expect(target).toBeInViewport();
  await expect(blockWithText(owner, 'Dönüşecek')).not.toBeInViewport();
});

test('turn into page creates a child page holding the content', async () => {
  const id = await newPage('Dönüşüm ebeveyni');
  await write(id, ['Önce', '- Sayfa olacak', '  - İç not', 'Sonra'].join('\n\n'));
  await open(owner, id);
  const m = await handleMenu(owner, 'Sayfa olacak');
  await m.getByRole('menuitem', { name: 'Dönüştür' }).click();
  await owner.getByRole('menu', { name: 'Dönüştür' }).getByRole('menuitemradio', { name: 'Sayfa', exact: true }).click();
  const sub = bodyOf(owner).getByTestId('subpage-block');
  await expect(sub).toHaveCount(1);
  await expect(sub).toContainText('Sayfa olacak');
  await owner.waitForTimeout(1500);
  await expect(sub).toHaveCount(1);
  // In place: between "Önce" and "Sonra".
  await expect.poll(async () => (await blocksOf(id)).map((b) => (b.type === 'subpage' ? 'subpage' : textOf(b)))).toEqual(['Önce', 'subpage', 'Sonra']);
  const child = (await blocksOf(id)).find((b) => b.type === 'subpage')!.props.pageId as string;
  await sub.click();
  await expect(owner).toHaveURL(new RegExp(`/p/${child}$`));
  await expect(owner.getByTestId('page-title')).toHaveText('Sayfa olacak');
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(bodyOf(owner)).toContainText('İç not');
});

test('move to another page', async () => {
  const dest = await newPage('Taşıma hedefi');
  const id = await newPage('Taşıma kaynağı');
  await write(id, ['Taşınacak blok', 'Kalan blok'].join('\n\n'));
  await open(owner, id);
  const m = await handleMenu(owner, 'Taşınacak blok');
  await m.getByRole('menuitem', { name: 'Taşı' }).click();
  const picker = owner.getByRole('dialog', { name: 'Taşı' });
  await picker.getByRole('combobox').fill('Taşıma hed');
  await owner.keyboard.press('Enter');
  await expect(owner.getByText('Blok taşındı: Taşıma hedefi')).toBeVisible();
  await expect(blockWithText(owner, 'Taşınacak blok')).toHaveCount(0);
  await expect.poll(async () => (await blocksOf(dest)).map(textOf)).toContain('Taşınacak blok');
  await expect.poll(async () => (await blocksOf(id)).map(textOf)).toEqual(['Kalan blok']);
  // ⌘⇧P opens the same picker.
  await caretAtEnd(owner, 'Kalan blok');
  await owner.keyboard.press(`${MOD}+Shift+KeyP`);
  await expect(owner.getByRole('dialog', { name: 'Taşı' })).toBeVisible();
  await owner.keyboard.press('Escape');

  // A subpage block moves its page: the page's parent becomes the destination, its block goes along.
  const child = await newPage('Taşınan alt sayfa', id);
  await comeBack(owner);
  await expect(bodyOf(owner).getByTestId('subpage-block')).toContainText('Taşınan alt sayfa');
  const sub = bodyOf(owner).locator('.bn-block-outer', { has: owner.getByTestId('subpage-block') });
  await sub.scrollIntoViewIfNeeded();
  await sub.locator('.bn-block-content').first().hover();
  await owner.locator('.bn-side-menu .ern-side-handle').click();
  await owner.getByRole('dialog', { name: 'Blok menüsü' }).getByRole('menuitem', { name: 'Taşı' }).click();
  await owner.getByRole('dialog', { name: 'Taşı' }).getByRole('combobox').fill('Taşıma hed');
  await owner.keyboard.press('Enter');
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(0);
  await expect
    .poll(async () => (await apiIn<{ pages: { id: string; parent_id: string | null }[] }>(owner, 'GET', '/api/tree')).pages.find((p) => p.id === child)?.parent_id)
    .toBe(dest);
  await expect.poll(async () => (await blocksOf(dest)).filter((b) => b.type === 'subpage').map((b) => b.props.pageId)).toEqual([child]);
});

test('a subpage block is its page: deleting it trashes the page, ⌘Z brings both back, a move elsewhere takes the block (F7)', async () => {
  const parent = await newPage('Silme ebeveyni');
  await write(parent, 'Üst metin');
  const child = await newPage('Silinecek alt', parent);
  const dest = await newPage('Başka üst');
  const inTree = async (id: string) =>
    (await apiIn<{ pages: { id: string; parent_id: string | null }[] }>(owner, 'GET', '/api/tree')).pages.find((p) => p.id === id) ?? null;
  // The parent's room socket, passed through; while `hold` is on, this browser's updates wait (a
  // slow socket: CI once saw the restore's answer beat the ⌘Z update to the room).
  let hold = false;
  const held: (string | Buffer)[] = [];
  let toRoom: ((m: string | Buffer) => void) | null = null;
  await owner.routeWebSocket(new RegExp(`/api/rooms/${parent}`), (ws) => {
    const server = ws.connectToServer();
    toRoom = (m) => server.send(m);
    ws.onMessage((m) => (hold ? held.push(m) : server.send(m)));
    server.onMessage((m) => ws.send(m));
  });
  await open(owner, parent);
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(1);

  // Delete the block from its menu: the page goes to the trash.
  const m = await handleMenu(owner, 'Silinecek alt');
  await m.getByRole('menuitem', { name: 'Sil' }).click();
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(0);
  await expect(owner.getByText('Sayfa çöp kutusuna taşındı.')).toBeVisible();
  await expect.poll(() => inTree(child)).toBeNull();

  // ⌘Z: the block is back and so is the page, under the same parent, once. The update reaches the
  // room only after the restore has been answered and its after-work has had time to run: the room
  // must not add a block of its own meanwhile (the editor's restore asks for none).
  await caretAtEnd(owner, 'Üst metin');
  hold = true;
  const restored = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/pages/${child}/restore`);
  await owner.keyboard.press(`${MOD}+KeyZ`);
  expect((await restored).status()).toBe(200);
  await expect.poll(async () => (await inTree(child))?.parent_id).toBe(parent);
  await owner.waitForTimeout(1000);
  hold = false;
  for (const m of held.splice(0)) toRoom!(m);
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(1);
  await expect.poll(async () => (await blocksOf(parent)).filter((b) => b.type === 'subpage').map((b) => b.props.pageId)).toEqual([child]);
  await owner.waitForTimeout(1000);
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(1);
  expect((await blocksOf(parent)).filter((b) => b.type === 'subpage').map((b) => b.props.pageId)).toEqual([child]);

  // Moved elsewhere (the sidebar's drag sends this move): the block leaves this open page live,
  // and that removal trashes nothing.
  await apiIn(owner, 'POST', `/api/pages/${child}/move`, { parent: { kind: 'page', id: dest } });
  await expect(bodyOf(owner).getByTestId('subpage-block')).toHaveCount(0);
  await expect.poll(async () => (await blocksOf(dest)).filter((b) => b.type === 'subpage').map((b) => b.props.pageId)).toEqual([child]);
  await owner.waitForTimeout(1000);
  expect((await inTree(child))?.parent_id).toBe(dest);
});

test('Alt-drag duplicates', async () => {
  const id = await newPage('Alt sürükle');
  await write(id, ['Kopya kaynağı', 'Alt satır'].join('\n\n'));
  await open(owner, id);
  const source = blockWithText(owner, 'Kopya kaynağı');
  await source.locator('.bn-block-content').first().hover();
  const handle = owner.locator('.bn-side-menu .ern-side-handle');
  await expect(handle).toBeVisible();
  const from = (await handle.boundingBox())!;
  const to = (await blockWithText(owner, 'Alt satır').boundingBox())!;
  await owner.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await owner.mouse.down();
  await owner.keyboard.down('Alt');
  await owner.mouse.move(to.x + to.width / 2, to.y + to.height - 3, { steps: 10 });
  await owner.mouse.up();
  await owner.keyboard.up('Alt');
  await expect(blockWithText(owner, 'Kopya kaynağı')).toHaveCount(2);
  const blocks = await (async () => {
    let out: Block[] = [];
    await expect.poll(async () => (out = await blocksOf(id)).map(textOf)).toEqual(['Kopya kaynağı', 'Alt satır', 'Kopya kaynağı']);
    return out;
  })();
  expect(new Set(blocks.map((b) => b.id)).size).toBe(3);
});

test('markdown line shortcuts: > makes a toggle, " makes a quote, a. makes a numbered list', async () => {
  const id = await newPage('Markdown satır');
  await write(id, 'Başlangıç');
  await open(owner, id);
  await caretAtEnd(owner, 'Başlangıç');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('> Açılır satır');
  await expect(blockEl(owner, 'toggleListItem').filter({ hasText: 'Açılır satır' })).toBeVisible();
  await owner.keyboard.press('Enter');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('" Alıntı satırı');
  await expect(blockEl(owner, 'quote').filter({ hasText: 'Alıntı satırı' })).toBeVisible();
  await owner.keyboard.press('Enter');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('a. Harfli madde');
  await expect(blockEl(owner, 'numberedListItem').filter({ hasText: 'Harfli madde' })).toBeVisible();
  await expect.poll(async () => (await blocksOf(id)).map((b) => b.type).filter((t) => t !== 'paragraph')).toEqual(['toggleListItem', 'quote', 'numberedListItem']);
});

test('inline shortcuts ** * ` ~ and $$', async () => {
  const id = await newPage('Markdown satır içi');
  await write(id, 'Başlangıç');
  await open(owner, id);
  await caretAtEnd(owner, 'Başlangıç');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('a **kalın** b *eğik* c `kod` d ~çizik~ e $$x^2$$ f');
  const line = blockEl(owner, 'paragraph').filter({ hasText: 'kalın' });
  await expect(line.locator('strong')).toHaveText('kalın');
  await expect(line.locator('em')).toHaveText('eğik');
  await expect(line.locator('code')).toHaveText('kod');
  await expect(line.locator('s')).toHaveText('çizik');
  await expect(line.getByTestId('inline-equation').locator('.katex')).toBeVisible();
  await expect
    .poll(async () => {
      const b = (await blocksOf(id))[1];
      const c = (b?.content ?? []) as { type: string; text?: string; styles?: Record<string, boolean>; props?: { latex?: string } }[];
      return c.map((x) => (x.type === 'inlineEquation' ? `eq:${x.props?.latex}` : `${x.text}:${Object.keys(x.styles ?? {}).join(',')}`));
    })
    .toEqual(['a :', 'kalın:bold', ' b :', 'eğik:italic', ' c :', 'kod:code', ' d :', 'çizik:strike', ' e :', 'eq:x^2', ' f:']);
});

test('⌘B/I/U/⇧S/E/K and ⌘⇧H', async () => {
  const id = await newPage('Biçim kısayolları');
  await write(id, 'bir iki üç dört beş altı yedi');
  await open(owner, id);
  const line = blockEl(owner, 'paragraph').first();
  for (const [word, key, tag] of [
    ['bir', `${MOD}+b`, 'strong'],
    ['iki', `${MOD}+i`, 'em'],
    ['üç', `${MOD}+u`, 'u'],
    ['dört', `${MOD}+Shift+s`, 's'],
    ['beş', `${MOD}+e`, 'code'],
  ] as const) {
    await selectWord(owner, 'bir iki', word);
    await owner.keyboard.press(key);
    await expect(line.locator(tag)).toHaveText(word);
  }
  // ⌘K: the link box over the selection.
  await selectWord(owner, 'bir iki', 'altı');
  await owner.keyboard.press(`${MOD}+k`);
  const box = owner.getByRole('dialog', { name: 'Bağlantı' });
  await box.getByRole('textbox').fill('example.test/altı');
  await owner.keyboard.press('Enter');
  await expect(line.locator('a')).toHaveText('altı');
  await expect(line.locator('a')).toHaveAttribute('href', 'https://example.test/altı');
  // ⌘⇧H repeats the last colour picked in the toolbar.
  await selectWord(owner, 'bir iki', 'yedi');
  await owner.locator('.ern-toolbar').getByRole('button', { name: 'Renk' }).click();
  await owner.getByRole('menu', { name: 'Renk' }).getByRole('menuitem', { name: 'Yeşil', exact: true }).click();
  await expect(line.locator('[data-style-type="textColor"][data-value="green"]')).toHaveText('yedi');
  await selectWord(owner, 'bir iki', 'bir');
  await owner.keyboard.press(`${MOD}+Shift+h`);
  await expect(line.locator('[data-style-type="textColor"][data-value="green"]').first()).toHaveText('bir');
});

test('⌘⇧E and the toolbar\'s Denklem make the selected text an inline equation', async () => {
  const id = await newPage('Denklem kısayolu');
  await write(id, 'alan x^2 ve y_1 burada');
  await open(owner, id);
  await selectWord(owner, 'alan x^2', 'x^2');
  await owner.keyboard.press(`${MOD}+Shift+KeyE`);
  const line = blockEl(owner, 'paragraph').first();
  await expect(line.getByTestId('inline-equation').locator('.katex')).toHaveCount(1);
  await selectWord(owner, 'alan', 'y_1');
  await owner.locator('.ern-toolbar').getByRole('button', { name: 'Denklem', exact: true }).click();
  await expect(line.getByTestId('inline-equation')).toHaveCount(2);
  await expect
    .poll(async () => ((await blocksOf(id))[0]!.content as { type: string; props?: { latex?: string } }[]).filter((c) => c.type === 'inlineEquation').map((c) => c.props?.latex))
    .toEqual(['x^2', 'y_1']);
});

test('toolbar color then reapply', async () => {
  const id = await newPage('Araç çubuğu');
  await write(id, 'sarı vurgu ve tekrar');
  await open(owner, id);
  const line = blockEl(owner, 'paragraph').first();
  await selectWord(owner, 'sarı vurgu', 'vurgu');
  const bar = owner.locator('.ern-toolbar');
  await expect(bar).toBeVisible();
  for (const name of ['Kalın', 'İtalik', 'Altı çizili', 'Üstü çizili', 'Kod', 'Denklem', 'Bağlantı', 'Renk', 'Dönüştür']) {
    await expect(bar.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await bar.getByRole('button', { name: 'Renk' }).click();
  await owner.getByRole('menu', { name: 'Renk' }).getByRole('menuitem', { name: 'Sarı arka plan' }).click();
  await expect(line.locator('[data-style-type="backgroundColor"][data-value="yellow"]')).toHaveText('vurgu');
  // The menu lists the last used colour first.
  await selectWord(owner, 'sarı vurgu', 'tekrar');
  await bar.getByRole('button', { name: 'Renk' }).click();
  const colors = owner.getByRole('menu', { name: 'Renk' });
  await expect(colors.getByText('Son kullanılan')).toBeVisible();
  await colors.getByRole('menuitem').first().click();
  await expect(line.locator('[data-style-type="backgroundColor"][data-value="yellow"]')).toHaveCount(2);
  // The toolbar's bold button and turn-into menu.
  await selectWord(owner, 'sarı vurgu', 'sarı');
  await bar.getByRole('button', { name: 'Kalın', exact: true }).click();
  await expect(line.locator('strong')).toHaveText('sarı');
  await bar.getByRole('button', { name: 'Dönüştür' }).click();
  await owner.getByRole('menu', { name: 'Dönüştür' }).getByRole('menuitemradio', { name: 'Başlık 3', exact: true }).click();
  await expect(blockEl(owner, 'heading')).toHaveAttribute('data-level', '3');
  await expect.poll(async () => (await blocksOf(id))[0]!.type).toBe('heading');
});

test('@ person, @ page, @ today; [[ page link', async () => {
  const target = await newPage('Bahsedilen sayfa');
  const id = await newPage('Bahsetmeler');
  await write(id, 'Başlangıç');
  await open(owner, id);
  await caretAtEnd(owner, 'Başlangıç');
  await owner.keyboard.type(' @');
  await expect(menu(owner).getByRole('group', { name: 'Kişiler' })).toBeVisible();
  await owner.keyboard.type('üye');
  await expect(menu(owner).getByRole('option').first()).toContainText('Üye Kişi');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('@bahsedilen');
  await expect(menu(owner).getByRole('option').first()).toContainText('Bahsedilen sayfa');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('@bugün');
  await expect(menu(owner).getByRole('option').first()).toContainText('Bugün');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('[[bahsed');
  await expect(menu(owner).getByRole('group', { name: 'Sayfaya bağlantı' })).toBeVisible();
  await owner.keyboard.press('Enter');
  const mentions = bodyOf(owner).getByTestId('mention');
  await expect(mentions).toHaveCount(4);
  await expect(mentions.nth(0)).toHaveText('@Üye Kişi');
  await expect(mentions.nth(1)).toContainText('Bahsedilen sayfa');
  await expect(mentions.nth(2)).toHaveText('@Bugün');
  await expect(mentions.nth(3)).toContainText('Bahsedilen sayfa');
  await expect
    .poll(async () => ((await blocksOf(id))[0]!.content as { type: string; props?: { kind?: string; id?: string } }[]).filter((c) => c.type === 'mention').map((c) => `${c.props?.kind}:${c.props?.kind === 'date' ? '' : c.props?.id}`))
    .toEqual([`user:${(await apiIn<{ users: { id: string; email: string }[] }>(owner, 'GET', '/api/users')).users.find((u) => u.email === MEMBER.email)!.id}`, `page:${target}`, 'date:', `page:${target}`]);
});

test('pasted markdown becomes blocks; ⌘⇧V pastes plain text', async () => {
  const id = await newPage('Yapıştırma');
  await write(id, 'Başlangıç');
  await open(owner, id);
  await caretAtEnd(owner, 'Başlangıç');
  await owner.keyboard.press('Enter');
  await paste(owner, { 'text/plain': '# Yapışan başlık\n\n- birinci madde\n- ikinci madde\n\n**kalın** yazı' });
  await expect(blockEl(owner, 'heading').filter({ hasText: 'Yapışan başlık' })).toBeVisible();
  await expect(blockEl(owner, 'bulletListItem')).toHaveCount(2);
  await expect(bodyOf(owner).locator('strong')).toHaveText('kalın');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('Düz:');
  await caretAtEnd(owner, 'Düz:');
  // This test's own clipboard, set and read back right before the key: an earlier test copied a
  // block link there. Chromium on Windows and Linux pastes from it on Ctrl+Shift+V by itself; on a
  // Mac it does not, so the paste event is sent by hand only when the key sent none.
  const plain = '# düz metin kalır';
  await ownerCtx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await owner.evaluate((t) => navigator.clipboard.writeText(t), plain);
  expect(await owner.evaluate(() => navigator.clipboard.readText())).toBe(plain);
  await owner.evaluate(() => {
    const w = window as unknown as { ernPastes: number };
    w.ernPastes = 0;
    window.addEventListener('paste', () => w.ernPastes++, { capture: true });
  });
  await owner.keyboard.press(`${MOD}+Shift+KeyV`);
  await owner.waitForTimeout(300);
  if ((await owner.evaluate(() => (window as unknown as { ernPastes: number }).ernPastes)) === 0) await paste(owner, { 'text/plain': plain });
  await expect(blockEl(owner, 'paragraph').filter({ hasText: 'Düz:' })).toContainText('Düz:# düz metin kalır');
  await expect(blockEl(owner, 'heading')).toHaveCount(1);
});

test('URL paste menu', async () => {
  const other = await newPage('Bağlantı hedefi');
  const id = await newPage('Adres yapıştırma');
  await write(id, 'Seçili kelime burada');
  await open(owner, id);
  // Onto a selection: the selected text becomes the link, no menu.
  await selectWord(owner, 'Seçili kelime', 'kelime');
  await paste(owner, { 'text/plain': 'https://example.test/secili' });
  await expect(blockEl(owner, 'paragraph').first().locator('a')).toHaveText('kelime');
  await expect(owner.getByRole('menu', { name: 'Yapıştırma seçenekleri' })).toHaveCount(0);
  // Elsewhere: a link and the menu; "Bağlantı olarak bırak" keeps it.
  await caretAtEnd(owner, 'Seçili kelime');
  await owner.keyboard.press('Enter');
  await paste(owner, { 'text/plain': 'https://example.test/yazi' });
  let options = owner.getByRole('menu', { name: 'Yapıştırma seçenekleri' });
  await expect(options.getByRole('menuitem', { name: 'Yer imi oluştur' })).toBeVisible();
  await expect(options.getByRole('menuitem', { name: 'Bahsetme' })).toHaveCount(0);
  await options.getByRole('menuitem', { name: 'Bağlantı olarak bırak' }).click();
  await expect(bodyOf(owner).locator('a', { hasText: 'https://example.test/yazi' })).toBeVisible();
  // "Yer imi oluştur": a bookmark block, its preview answered here (the address is invented).
  await owner.route('**/api/link-preview?**', (route) =>
    route.fulfill({ json: { url: 'https://example.test/yer-imi', title: 'Yer imi sayfası', description: null, image: null, icon: null } }),
  );
  await owner.keyboard.press('Enter');
  await paste(owner, { 'text/plain': 'https://example.test/yer-imi' });
  options = owner.getByRole('menu', { name: 'Yapıştırma seçenekleri' });
  await options.getByRole('menuitem', { name: 'Yer imi oluştur' }).click();
  await expect(blockEl(owner, 'bookmark')).toHaveCount(1);
  await expect(blockEl(owner, 'bookmark')).toContainText('Yer imi sayfası');
  await owner.unroute('**/api/link-preview?**');
  // An ErNation page address also offers "Bahsetme".
  await owner.keyboard.press('ArrowDown');
  await caretAtEnd(owner, 'https://example.test/yazi');
  await owner.keyboard.press('Enter');
  await paste(owner, { 'text/plain': `${new URL(owner.url()).origin}/p/${other}` });
  options = owner.getByRole('menu', { name: 'Yapıştırma seçenekleri' });
  await options.getByRole('menuitem', { name: 'Bahsetme' }).click();
  await expect(bodyOf(owner).getByTestId('mention')).toContainText('Bağlantı hedefi');
  await expect.poll(async () => (await blocksOf(id)).map((b) => b.type)).toContain('bookmark');
});

test('undo removes only my own text while the other person typed', async () => {
  const id = await newPage('Geri alma');
  await write(id, ['Sahibin satırı', 'Üyenin satırı'].join('\n\n'));
  await open(owner, id);
  await open(member, id);
  await caretAtEnd(owner, 'Sahibin satırı');
  await owner.keyboard.type(' sahip yazdı');
  await caretAtEnd(member, 'Üyenin satırı');
  await member.keyboard.type(' üye yazdı');
  await expect(bodyOf(owner)).toContainText('üye yazdı');
  await expect(bodyOf(member)).toContainText('sahip yazdı');
  await owner.keyboard.press(`${MOD}+z`);
  for (const page of [owner, member]) {
    await expect(bodyOf(page)).not.toContainText('sahip yazdı');
    await expect(bodyOf(page)).toContainText('üye yazdı');
  }
  await owner.keyboard.press(`${MOD}+Shift+z`);
  await expect(bodyOf(member)).toContainText('sahip yazdı');
});

test('a beforeinput historyUndo undoes like ⌘Z', async () => {
  const id = await newPage('Menüden geri al');
  await write(id, 'Burada');
  await open(owner, id);
  await caretAtEnd(owner, 'Burada');
  await owner.keyboard.type(' geri alınacak');
  await expect(bodyOf(owner)).toContainText('geri alınacak');
  const send = (inputType: string) =>
    bodyOf(owner).evaluate((el, t) => el.dispatchEvent(new InputEvent('beforeinput', { inputType: t, bubbles: true, cancelable: true })), inputType);
  await send('historyUndo');
  await expect(bodyOf(owner)).not.toContainText('geri alınacak');
  await send('historyRedo');
  await expect(bodyOf(owner)).toContainText('geri alınacak');
});

test('Esc selects the block, Delete removes it', async () => {
  const id = await newPage('Blok seçimi');
  await write(id, ['Kalacak üst', 'Silinecek blok', 'Kalacak alt', 'En alt'].join('\n\n'));
  await open(owner, id);
  await caretAtEnd(owner, 'Silinecek blok');
  await owner.keyboard.press('Escape');
  await expect(blockWithText(owner, 'Silinecek blok')).toHaveClass(/ern-block-selected/);
  await owner.keyboard.press('Delete');
  await expect(blockWithText(owner, 'Silinecek blok')).toHaveCount(0);
  // Shift+↓ grows the selection; Backspace removes both.
  await caretAtEnd(owner, 'Kalacak alt');
  await owner.keyboard.press('Escape');
  await owner.keyboard.press('Shift+ArrowDown');
  await expect(bodyOf(owner).locator('.ern-block-selected')).toHaveCount(2);
  await owner.keyboard.press('Backspace');
  await expect.poll(async () => (await blocksOf(id)).map(textOf)).toEqual(['Kalacak üst']);
});

test('copying part of a callout pastes into a paragraph as text', async () => {
  const id = await newPage('Kısmi kopya');
  await write(id, ['<callout icon="💡" color="gray_background">Callout içindeki metin</callout>', 'Hedef:'].join('\n'));
  await open(owner, id);
  await selectWord(owner, 'Callout içindeki', 'içindeki');
  const data = await bodyOf(owner).evaluate((el) => {
    const dt = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
    return Object.fromEntries(dt.types.map((t) => [t, dt.getData(t)]));
  });
  expect(Object.keys(data).length).toBeGreaterThan(0);
  await caretAtEnd(owner, 'Hedef:');
  await owner.keyboard.type(' ');
  await paste(owner, data);
  await expect(blockEl(owner, 'paragraph').filter({ hasText: 'Hedef:' })).toContainText('Hedef: içindeki');
  await expect(blockEl(owner, 'callout')).toHaveCount(1);
  await expect.poll(async () => (await blocksOf(id)).map((b) => b.type)).toEqual(['callout', 'paragraph']);
});

test('Tab and Shift+Tab nest and un-nest', async () => {
  const id = await newPage('Girinti');
  await write(id, ['- Üst madde', '- Alt madde'].join('\n'));
  await open(owner, id);
  await caretAtEnd(owner, 'Alt madde');
  await owner.keyboard.press('Tab');
  await expect.poll(async () => (await blocksOf(id)).map((b) => [textOf(b), b.children.map(textOf)])).toEqual([['Üst madde', ['Alt madde']]]);
  await owner.keyboard.press('Shift+Tab');
  await expect.poll(async () => (await blocksOf(id)).map(textOf)).toEqual(['Üst madde', 'Alt madde']);
});

test('⌘⇧↓ moves the block down; ⌘Enter checks a to-do; ⌘⌥T opens every toggle', async () => {
  const id = await newPage('Blok kısayolları');
  await write(
    id,
    [
      'Birinci',
      'İkinci',
      '- [ ] Görev',
      '<details><summary>Açılır bir</summary>',
      '\tGizli bir',
      '</details>',
      '<details><summary>Açılır iki</summary>',
      '\tGizli iki',
      '</details>',
      'Tür değişecek',
    ].join('\n'),
  );
  await open(owner, id);
  await caretAtEnd(owner, 'Birinci');
  await owner.keyboard.press(`${MOD}+Shift+ArrowDown`);
  await expect.poll(async () => (await blocksOf(id)).slice(0, 2).map(textOf)).toEqual(['İkinci', 'Birinci']);
  await caretAtEnd(owner, 'Görev');
  await owner.keyboard.press(`${MOD}+Enter`);
  await expect(blockEl(owner, 'checkListItem')).toHaveAttribute('data-checked', 'true');
  await expect(bodyOf(owner).getByText('Gizli bir')).toBeHidden();
  await caretAtEnd(owner, 'Açılır bir');
  await owner.keyboard.press(pageMac ? 'Meta+Alt+KeyT' : 'Control+Alt+KeyT');
  await expect(bodyOf(owner).getByText('Gizli bir')).toBeVisible();
  await expect(bodyOf(owner).getByText('Gizli iki')).toBeVisible();
  await owner.keyboard.press(pageMac ? 'Meta+Alt+KeyT' : 'Control+Alt+KeyT');
  await expect(bodyOf(owner).getByText('Gizli iki')).toBeHidden();
  // ⌘⌥1 / Ctrl+Shift+1: heading 1; ⌘⌥0: back to text.
  await caretAtEnd(owner, 'Tür değişecek');
  await owner.keyboard.press(pageMac ? 'Meta+Alt+Digit1' : 'Control+Shift+Digit1');
  await expect(blockEl(owner, 'heading').filter({ hasText: 'Tür değişecek' }).locator('h1')).toBeVisible();
  await owner.keyboard.press(pageMac ? 'Meta+Alt+Digit4' : 'Control+Shift+Digit4');
  await expect(blockEl(owner, 'checkListItem').filter({ hasText: 'Tür değişecek' })).toBeVisible();
  // ⌘D duplicates.
  await owner.keyboard.press(`${MOD}+d`);
  await expect(blockWithText(owner, 'Tür değişecek')).toHaveCount(2);
});

test('dragging in the left margin selects the blocks it crosses', async () => {
  const id = await newPage('Kenar seçimi');
  await write(id, ['Seçilecek bir', 'Seçilecek iki', 'Dışarıda kalan'].join('\n\n'));
  await open(owner, id);
  const one = (await blockWithText(owner, 'Seçilecek bir').boundingBox())!;
  const two = (await blockWithText(owner, 'Seçilecek iki').boundingBox())!;
  const x = one.x - 110;
  // A plain click in the margin stays a click (its mousedown is not cancelled).
  await owner.evaluate(() => {
    (window as unknown as { downs: number }).downs = 0;
    document.addEventListener('mousedown', () => (window as unknown as { downs: number }).downs++, true);
  });
  await owner.mouse.click(x, one.y + 4);
  expect(await owner.evaluate(() => (window as unknown as { downs: number }).downs)).toBe(1);
  await expect(bodyOf(owner).locator('.ern-block-selected')).toHaveCount(0);
  await owner.mouse.move(x, one.y + 4);
  await owner.mouse.down();
  await owner.mouse.move(x + 40, two.y + two.height / 2, { steps: 6 });
  await owner.mouse.up();
  await expect(bodyOf(owner).locator('.ern-block-selected')).toHaveCount(2);
  await expect(blockWithText(owner, 'Dışarıda kalan')).not.toHaveClass(/ern-block-selected/);
  await owner.keyboard.press('Delete');
  await expect.poll(async () => (await blocksOf(id)).map(textOf)).toEqual(['Dışarıda kalan']);
});

test('Shift+Enter makes a soft line break inside the block', async () => {
  const id = await newPage('Yumuşak satır');
  await write(id, 'Satır bir');
  await open(owner, id);
  await caretAtEnd(owner, 'Satır bir');
  await owner.keyboard.press('Shift+Enter');
  await owner.keyboard.type('Satır iki');
  await expect(blockEl(owner, 'paragraph')).toHaveCount(1);
  await expect.poll(async () => (await blocksOf(id)).map(textOf)).toEqual(['Satır bir\nSatır iki']);
});

test(': opens the emoji picker and inserts the chosen emoji', async () => {
  const id = await newPage('Emoji');
  await write(id, 'Gülen yüz');
  await open(owner, id);
  await caretAtEnd(owner, 'Gülen yüz');
  await owner.keyboard.type(' :smile');
  const emoji = owner.locator('[aria-rowindex] .bn-frimousse-emoji').first();
  await expect(emoji).toBeVisible();
  await owner.keyboard.press('Enter');
  await expect(emoji).toBeHidden();
  await expect.poll(async () => textOf((await blocksOf(id))[0]!)).toMatch(/^Gülen yüz \p{Extended_Pictographic}/u);
});

