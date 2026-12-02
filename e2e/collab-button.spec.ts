import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi, uploadIn } from './helpers';

// Plan 6 Task 11: the "Düğme" / "Button" block. "/Düğme" adds a button with its settings open;
// the owner names it, picks an emoji and writes the blocks to insert in a nested editor; a click
// inserts a copy next to the button (below or above); the other browser sees it live; a reader
// who cannot edit sees it disabled; MCP fetch and update-page keep the ernation-button fence; a
// button copied to another page, or a page duplicated and its original purged, still has its
// template's image; deleting an inserted copy trashes nothing.

const { watch, errors, unexpected } = createWatch([
  /^(owner|member) 401 GET \/auth\/me$/,
  // The invalid button write (F13) is refused on purpose; the purged page and its file are gone on purpose.
  /^owner 400 PUT \/api\/pages\/[0-9a-f-]+\/content$/,
  /^owner 404 GET \/api\/(pages|files)\/[0-9a-f-]+(\/[0-9a-f-]+)?$/,
]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
let memberId = '';

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const buttonOf = (page: Page) => bodyOf(page).getByTestId('button-block');
const settingsOf = (page: Page) => page.getByTestId('button-settings');
const nestedOf = (page: Page) => settingsOf(page).getByTestId('button-blocks-editor');
const menu = (page: Page) => page.getByTestId('suggestion-menu');

type Block = { id: string; type: string; props: Record<string, unknown>; content?: unknown; children: Block[] };

async function newPage(title: string, parent = ts): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: parent }, title })).page.id;
}
async function setBlocks(id: string, blocks: unknown[]) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', blocks });
}
/** The page's blocks as the server keeps them (its D1 copy follows within a second here). */
async function blocksOf(id: string): Promise<Block[]> {
  return JSON.parse((await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content?format=json`)).content) as Block[];
}
async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}
const buttonBlock = (template: unknown[], props: Record<string, unknown> = {}) => ({
  type: 'button',
  props: { name: 'Toplantı notu', icon: '📝', position: 'below', blocks: JSON.stringify(template), ...props },
});
const heading = (text: string) => ({ type: 'heading', props: { level: 2 }, content: [{ type: 'text', text, styles: {} }] });
const todo = (text: string) => ({ type: 'checkListItem', props: {}, content: [{ type: 'text', text, styles: {} }] });
const image = (url: string) => ({ type: 'image', props: { url, name: 'resim.png' } });

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** The page's file at `url` downloads as a PNG, as seen from the browser. */
async function loads(page: Page, url: string): Promise<boolean> {
  return page.evaluate(async (u) => {
    const res = await fetch(u);
    return res.ok && (res.headers.get('content-type') ?? '').startsWith('image/');
  }, url);
}

async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const res = await owner.request.post('/mcp', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  expect(res.status()).toBe(200);
  const text = await res.text();
  expect(text).not.toContain('"isError":true');
  return text;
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
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Düğme Ekibi ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

let main = '';

test('"/Düğme" adds a button with its settings open; the owner names it "Toplantı notu", picks 📝 and types a heading and a to-do in "Eklenecek bloklar"; clicking twice inserts two copies below it', async () => {
  main = await newPage('Düğmeli sayfa');
  await open(owner, main);
  await bodyOf(owner).locator('.bn-inline-content').first().click();
  await owner.keyboard.type('/düğme');
  await expect(menu(owner).getByRole('option').first()).toContainText('Düğme');
  await owner.keyboard.press('Enter');
  // The new button's settings are open at once, with its name "Yeni düğme".
  await expect(settingsOf(owner)).toBeVisible();
  const name = owner.getByLabel('Düğme adı');
  await expect(name).toHaveValue('Yeni düğme');
  await expect(settingsOf(owner)).toContainText('Blok ekle');
  await name.fill('Toplantı notu');
  await settingsOf(owner).getByTestId('button-icon').click();
  const picker = owner.getByRole('dialog', { name: 'Simge' });
  await picker.getByRole('searchbox').fill('not');
  await picker.locator('.emoji-cell', { hasText: '📝' }).first().click();
  await expect(settingsOf(owner).getByTestId('button-icon')).toHaveText('📝');
  // The blocks to insert: a heading and a to-do, typed in the nested editor.
  await nestedOf(owner).click();
  await owner.keyboard.type('## Gündem');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('[] Karar');
  await expect(nestedOf(owner).locator('[data-content-type="heading"]')).toContainText('Gündem');
  await expect(nestedOf(owner).locator('[data-content-type="checkListItem"]')).toContainText('Karar');
  await settingsOf(owner).getByTestId('button-done').click();
  await expect(settingsOf(owner)).toHaveCount(0);

  await expect(buttonOf(owner)).toContainText('📝');
  await expect(buttonOf(owner)).toContainText('Toplantı notu');
  await buttonOf(owner).click();
  await buttonOf(owner).click();
  await expect(bodyOf(owner).locator('.bn-block-content[data-content-type="heading"]')).toHaveCount(2);
  await expect(bodyOf(owner).locator('.bn-block-content[data-content-type="checkListItem"]')).toHaveCount(2);
  await expect.poll(async () => (await blocksOf(main)).map((b) => b.type).join(',')).toContain('button,heading,checkListItem,heading,checkListItem');
  const blocks = await blocksOf(main);
  const ids = blocks.map((b) => b.id);
  expect(new Set(ids).size).toBe(ids.length);
  const at = blocks.findIndex((b) => b.type === 'button');
  expect(blocks.slice(at + 1, at + 5).map((b) => b.type)).toEqual(['heading', 'checkListItem', 'heading', 'checkListItem']);
  expect(blocks[at]!.props).toMatchObject({ name: 'Toplantı notu', icon: '📝', position: 'below' });
});

test('"Düğmenin üstüne" inserts above', async () => {
  await owner.reload();
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await buttonOf(owner).hover();
  await bodyOf(owner).getByTestId('button-gear').click();
  await expect(settingsOf(owner)).toBeVisible();
  await settingsOf(owner).getByLabel('Düğmenin üstüne').check();
  await settingsOf(owner).getByTestId('button-done').click();
  await expect(settingsOf(owner)).toHaveCount(0);
  await expect.poll(async () => (await blocksOf(main)).find((b) => b.type === 'button')?.props.position).toBe('above');
  const before = (await blocksOf(main)).length;
  await buttonOf(owner).click();
  await expect.poll(async () => (await blocksOf(main)).length).toBe(before + 2);
  const blocks = await blocksOf(main);
  const at = blocks.findIndex((b) => b.type === 'button');
  expect(blocks.slice(at - 2, at).map((b) => b.type)).toEqual(['heading', 'checkListItem']);
});

test('closing the settings with nothing changed writes nothing', async () => {
  await buttonOf(owner).hover();
  await bodyOf(owner).getByTestId('button-gear').click();
  await expect(settingsOf(owner)).toBeVisible();
  const before = JSON.stringify((await blocksOf(main)).find((b) => b.type === 'button'));
  await owner.keyboard.press('Escape');
  await expect(settingsOf(owner)).toHaveCount(0);
  await owner.waitForTimeout(1_500);
  expect(JSON.stringify((await blocksOf(main)).find((b) => b.type === 'button'))).toBe(before);
});

test('the other browser sees the button and the inserted blocks live', async () => {
  await open(member, main);
  await expect(buttonOf(member)).toContainText('Toplantı notu');
  await expect(buttonOf(member)).not.toHaveAttribute('aria-disabled', 'true');
  const headings = bodyOf(member).locator('.bn-block-content[data-content-type="heading"]');
  const n = await headings.count();
  await buttonOf(owner).click();
  await expect(headings).toHaveCount(n + 1, { timeout: 5_000 });
  // And the other way: the member's click shows in the owner's page.
  const mine = bodyOf(owner).locator('.bn-block-content[data-content-type="heading"]');
  await buttonOf(member).click();
  await expect(mine).toHaveCount(n + 2, { timeout: 5_000 });
});

test('a guest with view sees the button disabled with the tooltip and no gear', async () => {
  const closed = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Kapalı Düğme ${Date.now().toString(36)}`, access: 'closed' })).teamspace.id;
  const id = await newPage('Salt okunur düğme', closed);
  await setBlocks(id, [buttonBlock([heading('Gizli şablon')])]);
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'view' });
  await open(member, id);
  const button = buttonOf(member);
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('aria-disabled', 'true');
  await expect(button).toHaveAttribute('title', 'Düğmeyi kullanmak için düzenleme izni gerekir.');
  await button.hover();
  await expect(bodyOf(member).getByTestId('button-gear')).toHaveCount(0);
  await button.click({ force: true });
  await member.waitForTimeout(500);
  expect((await blocksOf(id)).map((b) => b.type)).toEqual(['button']);
  await expect(bodyOf(member).locator('.bn-block-content[data-content-type="heading"]')).toHaveCount(0);
});

test('MCP fetch shows the ernation-button fence; update-page writing the same markdown back keeps the button and its template', async () => {
  const id = await newPage('MCP düğmesi');
  await setBlocks(id, [buttonBlock([heading('Gündem'), todo('Karar')])]);
  const { token } = await apiIn<{ token: string }>(owner, 'POST', '/api/tokens', { label: 'Düğme ajanı' });
  const fetched = JSON.parse((await mcp(token, 'fetch', { id })).split('\n').find((l) => l.startsWith('data:'))!.slice(5)) as { result: { content: { text: string }[]; structuredContent?: { content?: string } } };
  const md = fetched.result.structuredContent?.content ?? (JSON.parse(fetched.result.content[0]!.text) as { content: string }).content;
  expect(md).toContain('```ernation-button name="Toplantı notu" icon="📝" position="below"');
  expect(md).toContain('## Gündem');
  expect(md).toContain('- [ ] Karar');
  await mcp(token, 'update-page', { id, content: { mode: 'replace', markdown: md } });
  const blocks = await blocksOf(id);
  expect(blocks.map((b) => b.type)).toEqual(['button']);
  const template = JSON.parse(blocks[0]!.props.blocks as string) as Block[];
  expect(template.map((b) => b.type)).toEqual(['heading', 'checkListItem']);
  expect(blocks[0]!.props).toMatchObject({ name: 'Toplantı notu', icon: '📝', position: 'below' });
  // A button that holds a button or a sub-page is refused (F13).
  const nested = ['```ernation-button name="A" icon="" position="below"', '<page id="00000000-0000-4000-8000-000000000000">Alt</page>', '```'].join('\n');
  const res = await owner.request.put(`/api/pages/${id}/content`, { data: { mode: 'replace', markdown: nested } });
  expect(res.status()).toBe(400);
  expect((await res.json()).code).toBe('invalid_content');
  expect((await blocksOf(id)).map((b) => b.type)).toEqual(['button']);
});

test('the button copied to another page and clicked there copies its image under that page; the original still loads', async () => {
  const a = await newPage('Düğme kaynağı');
  await open(owner, a);
  const url = await uploadIn(owner, a, 'resim.png', 'image/png', PNG);
  await setBlocks(a, [buttonBlock([image(url)])]);
  const b = await newPage('Düğme hedefi');
  // A copy of the block pasted into page B (its template still names A's file).
  await setBlocks(b, [buttonBlock([image(url)])]);
  await open(owner, b);
  await buttonOf(owner).click();
  await expect(bodyOf(owner).locator('.bn-block-content[data-content-type="image"]')).toHaveCount(1, { timeout: 10_000 });
  await expect.poll(async () => (await blocksOf(b)).length).toBe(2);
  const copied = (await blocksOf(b)).find((x) => x.type === 'image')!.props.url as string;
  expect(copied).toMatch(new RegExp(`^/api/files/${b}/`));
  expect(copied).not.toBe(url);
  expect(await loads(owner, copied)).toBe(true);
  expect(await loads(owner, url)).toBe(true);
  // The template of the button itself still names the original.
  expect(JSON.parse((await blocksOf(b))[0]!.props.blocks as string)[0].props.url).toBe(url);
});

test('duplicate a page whose button template has an image, purge the original, click the copy\'s button: the image loads', async () => {
  const a = await newPage('Çoğaltılacak düğme');
  await open(owner, a);
  const url = await uploadIn(owner, a, 'resim.png', 'image/png', PNG);
  await setBlocks(a, [buttonBlock([image(url)])]);
  const copy = (await apiIn<{ page: { id: string } }>(owner, 'POST', `/api/pages/${a}/duplicate`, {})).page.id;
  await apiIn(owner, 'DELETE', `/api/pages/${a}`);
  await apiIn(owner, 'DELETE', `/api/trash/${a}`);
  expect(await loads(owner, url)).toBe(false);
  await open(owner, copy);
  await buttonOf(owner).click();
  await expect(bodyOf(owner).locator('.bn-block-content[data-content-type="image"]')).toHaveCount(1, { timeout: 10_000 });
  await expect.poll(async () => (await blocksOf(copy)).length).toBe(2);
  const shown = (await blocksOf(copy)).find((x) => x.type === 'image')!.props.url as string;
  expect(shown).toMatch(new RegExp(`^/api/files/${copy}/`));
  expect(await loads(owner, shown)).toBe(true);
  await expect(bodyOf(owner).locator('.bn-block-content[data-content-type="image"] img')).toBeVisible();
});

test('deleting an inserted copy trashes nothing; a template holding a sub-page or a button is refused (F13)', async () => {
  const id = await newPage('Silinecek kopya');
  const kid = await newPage('Alt sayfa', ts);
  // A sub-page (or a button) in a template cannot be saved: a copy would share the page's id.
  for (const bad of [{ type: 'subpage', props: { pageId: kid, label: 'Alt sayfa' } }, buttonBlock([])]) {
    const res = await owner.request.put(`/api/pages/${id}/content`, { data: { mode: 'replace', blocks: [buttonBlock([heading('Kopya başlığı'), bad])] } });
    expect(res.status()).toBe(400);
    expect((await res.json()).code).toBe('invalid_content');
  }
  await setBlocks(id, [buttonBlock([heading('Kopya başlığı')])]);
  const before = (await apiIn<{ pages: { id: string }[] }>(owner, 'GET', '/api/trash')).pages.length;
  await open(owner, id);
  await buttonOf(owner).click();
  const copy = bodyOf(owner).locator('.bn-block-content[data-content-type="heading"]');
  await expect(copy).toHaveCount(1);
  // The block menu's "Sil" on the inserted copy.
  await copy.hover();
  await owner.locator('.bn-side-menu .ern-side-handle').click();
  await owner.getByRole('dialog', { name: 'Blok menüsü' }).getByRole('menuitem', { name: 'Sil' }).click();
  await expect(copy).toHaveCount(0);
  await expect(buttonOf(owner)).toBeVisible();
  await owner.waitForTimeout(1_500);
  expect((await apiIn<{ pages: { id: string }[] }>(owner, 'GET', '/api/trash')).pages.length).toBe(before);
  // Both pages are still in the tree (a trashed page would have left it).
  const tree = (await apiIn<{ pages: { id: string }[] }>(owner, 'GET', '/api/tree')).pages;
  expect(tree.some((p) => p.id === id) && tree.some((p) => p.id === kid)).toBe(true);
});

test('the block menu\'s "Düğmeyi düzenle" opens the settings with the name focused; the gear pressed again closes them', async () => {
  const id = await newPage('Menüden düzenle');
  await setBlocks(id, [buttonBlock([heading('Gündem')])]);
  await open(owner, id);
  await buttonOf(owner).hover();
  await owner.locator('.bn-side-menu .ern-side-handle').click();
  await owner.getByRole('dialog', { name: 'Blok menüsü' }).getByRole('menuitem', { name: 'Düğmeyi düzenle' }).click();
  await expect(settingsOf(owner)).toBeVisible();
  await expect(owner.getByLabel('Düğme adı')).toBeFocused();
  // A press on the gear while the settings are open closes them and does not reopen them (nothing changed: nothing written).
  await bodyOf(owner).getByTestId('button-gear').click();
  await expect(settingsOf(owner)).toHaveCount(0);
  await owner.waitForTimeout(300);
  await expect(settingsOf(owner)).toHaveCount(0);
});
