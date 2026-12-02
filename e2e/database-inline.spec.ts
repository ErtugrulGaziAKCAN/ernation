import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { seedViewsDb, VIEWS_DB_TITLE } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, row, signInViaUi, networkQuiet } from './helpers';

// Plan 5 Task 10: databases inside a page's body. "/Veritabanı - Satır içi" makes an inline
// database (its block is the database: F13), "/Bağlantılı görünüm" a linked view of another one
// with its own view settings (F15), a simple table turns into a database (F14), an inline database
// turns into a full page and back, and a page duplicate copies its linked views' settings (F16).
// A database the reader cannot see shows one line and nothing of it. createWatch fails the run on
// any console error, Content-Security-Policy violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([
  /^(owner|member) 401 GET \/auth\/me$/,
  // A database the member cannot see (Review Focus 4): its block reads it and shows no access.
  /^member 404 GET \/api\/linked-views\/[0-9a-f-]{36}$/,
  /^member 404 GET \/api\/databases\/[0-9a-f-]{36}$/,
  // A member who may edit the page asks for a link of their own for the hidden database's block: refused as missing.
  /^member 404 POST \/api\/linked-views$/,
  // A deleted link read back to prove it is gone.
  /^owner 404 GET \/api\/linked-views\/[0-9a-f-]{36}$/,
]);

test.describe.configure({ mode: 'serial' });

type Block = { id: string; type: string; props: Record<string, string>; children: Block[] };
type Link = { id: string; host: string; block: string; database: string; views: { id: string; name: string; filter: unknown }[] };

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
let memberId = '';
let views = '';

const bodyOf = (page: Page) => page.getByTestId('editor-body');
const dbBlocks = (page: Page) => bodyOf(page).getByTestId('database-block');
const linksPosted = (page: Page) => page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/linked-views' && r.status() === 201);

async function newPage(title: string, parent: { kind: string; id: string } = { kind: 'teamspace', id: ts }): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent, title })).page.id;
}
async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}
async function blocksOf(id: string): Promise<Block[]> {
  return JSON.parse((await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content?format=json`)).content) as Block[];
}
const databaseBlocks = async (id: string) => (await blocksOf(id)).filter((b) => b.type === 'database');
/** Types "/" and `query` on an empty last line, then picks the first item (which must read `title`). */
async function slash(page: Page, query: string, title: string) {
  await bodyOf(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  const menu = page.getByTestId('suggestion-menu');
  await expect(menu).toBeVisible();
  await page.keyboard.type(query);
  await expect(menu.getByRole('option').first()).toContainText(title);
  await page.keyboard.press('Enter');
}
async function shareWith(id: string, level: string) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level });
}
/** The block menu of the block `target` lies in. */
async function blockMenu(page: Page, target: Locator): Promise<Locator> {
  // Near the block's top, where the gutter's handle sits (a database block is taller than the screen).
  await target.scrollIntoViewIfNeeded();
  await target.hover({ position: { x: 12, y: 8 } });
  const handle = page.locator('.bn-side-menu .ern-side-handle');
  await expect(handle).toBeVisible();
  await handle.click();
  const menu = page.getByRole('dialog', { name: 'Blok menüsü' });
  await expect(menu).toBeVisible();
  return menu;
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
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Satır İçi Ekibi', access: 'closed' })).teamspace.id;
  views = (await seedViewsDb(owner, ts)).id;
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('"/Veritabanı - Satır içi" adds a table inside the page; typing rows works; the database is in the sidebar under the page', async () => {
  const host = await newPage('Satır içi sayfa');
  await open(owner, host);
  const made = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/databases' && r.ok());
  await slash(owner, 'Veritabanı - Satır', 'Veritabanı - Satır içi');
  const id = ((await (await made).json()) as { page: { id: string } }).page.id;
  const block = dbBlocks(owner);
  await expect(block).toHaveCount(1);
  await expect(block.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  const created = owner.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/databases/${id}/rows/from-template`) && r.ok());
  await block.getByTestId('db-new-row').click();
  const rowId = ((await (await created).json()) as { rows: { id: string }[] }).rows[0]!.id;
  const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/pages/${rowId}/properties`) && r.ok());
  await owner.keyboard.type('Satır içi görev');
  await owner.keyboard.press('Enter');
  await saved;
  // The keys went to the table, not the page: the body holds the database block and no such text.
  await expect.poll(async () => (await databaseBlocks(host)).map((b) => b.props), { timeout: 10_000 }).toEqual([{ databaseId: id, linkId: '' }]);
  expect(JSON.stringify(await blocksOf(host))).not.toContain('Satır içi görev');
  await owner.reload();
  await expect(dbBlocks(owner).locator(`tr[data-row="${rowId}"]`)).toContainText('Satır içi görev', { timeout: 15_000 });
  const db = await apiIn<{ database: { inline: boolean } }>(owner, 'GET', `/api/databases/${id}`);
  expect(db.database.inline).toBe(true);
  // In the sidebar under the page (the page's row opened).
  const hostRow = row(owner, 'Satır içi sayfa');
  await hostRow.locator('> .row').focus();
  await owner.keyboard.press('ArrowRight');
  await expect(hostRow.locator(`[data-testid="page-row"][data-page-id="${id}"]`)).toBeVisible({ timeout: 15_000 });
});

test('an inline database on a row page renders and works although it is not in the tree (F13)', async () => {
  const rowId = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${views}/rows`, { rows: [{ title: 'Satırın sayfası' }] })).rows[0]!.id;
  const made = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: rowId }, title: 'Satırdaki tablo', inline: true });
  await open(owner, rowId);
  const block = dbBlocks(owner);
  await expect(block.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await expect(block.getByTestId('db-embed-title')).toHaveText('Satırdaki tablo');
  await expect(block.getByTestId('db-elsewhere')).toHaveCount(0);
  const created = owner.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/databases/${made.page.id}/rows/from-template`) && r.ok());
  await block.getByTestId('db-new-row').click();
  await created;
  await expect(block.locator('tbody tr[data-row]')).toHaveCount(1);
});

test('"/Bağlantılı görünüm" shows Görevler (görünümler); a filter on it leaves the source\'s own views unchanged; a cell edit in it shows in the source', async () => {
  const host = await newPage('Bağlantı sayfası');
  await open(owner, host);
  await slash(owner, 'bağlantılı', 'Bağlantılı görünüm');
  const picker = owner.getByTestId('linked-view-picker');
  await expect(picker.getByText('Bir veritabanı seçin')).toBeVisible();
  await owner.keyboard.type('görünümler');
  const posted = linksPosted(owner);
  await picker.locator(`[role="option"][data-page-id="${views}"]`).click();
  const link = ((await (await posted).json()) as { link: Link }).link;
  const block = dbBlocks(owner);
  await expect(block.getByTestId('db-embed-source')).toHaveText(`↗ ${VIEWS_DB_TITLE}`, { timeout: 15_000 });
  await expect(block.getByTestId('db-table')).toBeVisible();
  const before = (await apiIn<{ database: { views: unknown[] } }>(owner, 'GET', `/api/databases/${views}`)).database.views;
  // A filter saved for everyone on the linked view goes to its own set.
  await block.getByTestId('db-filter-button').click();
  await owner.getByRole('menu', { name: 'Filtre ekle' }).getByRole('menuitem', { name: 'Durum', exact: true }).click();
  await owner.locator('.db-rule-pop').getByTestId('db-rule-pick').click();
  await owner.getByRole('listbox', { name: 'Durum' }).getByRole('option', { name: 'Tamamlandı', exact: true }).click();
  await owner.keyboard.press('Escape');
  const linkSaved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/linked-views/${link.id}` && r.ok());
  await block.getByTestId('db-draft-save').click();
  await linkSaved;
  const after = await apiIn<{ link: Link }>(owner, 'GET', `/api/linked-views/${link.id}?database=${views}`);
  expect(after.link.views[0]!.filter).not.toBeNull();
  expect((await apiIn<{ database: { views: unknown[] } }>(owner, 'GET', `/api/databases/${views}`)).database.views).toEqual(before);
  // A title edit in the linked view is the row's: the source shows it.
  const first = block.locator('tbody tr[data-row]').first();
  const rowId = (await first.getAttribute('data-row'))!;
  const saved = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/pages/${rowId}/properties`) && r.ok());
  await first.locator('[data-property="title"]').getByTestId('db-cell-value').focus();
  await owner.keyboard.press('Enter');
  await owner.keyboard.press('ControlOrMeta+A');
  await owner.keyboard.type('Bağlantıdan düzenlendi');
  await owner.keyboard.press('Enter');
  await saved;
  await owner.goto(`/p/${views}`);
  await expect(owner.getByTestId('db-table').locator(`tr[data-row="${rowId}"]`)).toContainText('Bağlantıdan düzenlendi', { timeout: 15_000 });
});

test('a member who cannot see the database sees "Erişiminiz olmayan bir veritabanı" and no title (Review Focus 4)', async () => {
  const secret = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Gizli maaşlar' });
  const host = await newPage('Paylaşılan özet');
  const link = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host, block: crypto.randomUUID(), database: secret.page.id });
  await apiIn(owner, 'PUT', `/api/pages/${host}/content`, {
    mode: 'replace',
    blocks: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Özet', styles: {} }] },
      { id: link.link.block, type: 'database', props: { databaseId: secret.page.id, linkId: link.link.id } },
    ],
  });
  await shareWith(host, 'view');
  await open(member, host);
  const block = dbBlocks(member);
  await expect(block.getByTestId('db-no-access')).toHaveText('Erişiminiz olmayan bir veritabanı', { timeout: 15_000 });
  await expect(block).not.toContainText('Gizli maaşlar');
  await expect(block.getByTestId('db-table')).toHaveCount(0);
  expect(await block.innerHTML()).not.toContain(secret.page.id);
  // A member who may edit the page sees the same, and nothing of it is written (review M10).
  await shareWith(host, 'edit');
  await open(member, host);
  await expect(dbBlocks(member).getByTestId('db-no-access')).toHaveText('Erişiminiz olmayan bir veritabanı', { timeout: 15_000 });
  await expect(dbBlocks(member)).not.toContainText('Gizli maaşlar');
  expect((await databaseBlocks(host))[0]!.props.linkId).toBe(link.link.id);
});

test("undo of a deleted linked block brings back its own view settings (P5-R77)", async () => {
  const host = await newPage('Geri alınan bağlantı');
  const made = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host, block: crypto.randomUUID(), database: views });
  await apiIn(owner, 'PATCH', `/api/linked-views/${made.link.id}`, { ops: [{ op: 'update', id: made.link.views[0]!.id, patch: { name: 'Saklanan görünüm' } }] });
  await apiIn(owner, 'PUT', `/api/pages/${host}/content`, {
    mode: 'replace',
    blocks: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Üst satır', styles: {} }] },
      { id: made.link.block, type: 'database', props: { databaseId: views, linkId: made.link.id } },
    ],
  });
  await open(owner, host);
  await expect(dbBlocks(owner).getByTestId('db-embed-title')).toHaveText('Saklanan görünüm', { timeout: 15_000 });
  const menu = await blockMenu(owner, dbBlocks(owner));
  const deleted = owner.waitForResponse((r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === `/api/linked-views/${made.link.id}` && r.ok());
  await menu.getByRole('menuitem', { name: 'Sil' }).click();
  await deleted;
  await expect(dbBlocks(owner)).toHaveCount(0);
  // ⌘Z in the page: the block comes back with its id, and its own row with it.
  const revived = linksPosted(owner);
  await bodyOf(owner).getByText('Üst satır').click();
  await owner.keyboard.press('ControlOrMeta+Z');
  expect(((await (await revived).json()) as { link: Link }).link.id).toBe(made.link.id);
  await expect(dbBlocks(owner).getByTestId('db-embed-title')).toHaveText('Saklanan görünüm', { timeout: 15_000 });
});

test("deleting a copied linked block that still names the source page's link leaves that link (P5-R77)", async () => {
  const source = await newPage('Kaynak bağlantı sayfası');
  const copyPage = await newPage('Kopya bağlantı sayfası');
  const made = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host: source, block: crypto.randomUUID(), database: views });
  await apiIn(owner, 'PATCH', `/api/linked-views/${made.link.id}`, { ops: [{ op: 'update', id: made.link.views[0]!.id, patch: { name: 'Kaynağın ayarı' } }] });
  // The paste of the source's block: the same props under a new block id.
  await apiIn(owner, 'PUT', `/api/pages/${copyPage}/content`, {
    mode: 'replace',
    blocks: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Kopya üstü', styles: {} }] },
      { type: 'database', props: { databaseId: views, linkId: made.link.id } },
    ],
  });
  // The member types in the copy's page (edit_content) but may not give the block a link of its own:
  // it keeps naming the source's link while they delete it.
  await shareWith(copyPage, 'edit_content');
  await shareWith(source, 'view');
  await shareWith(views, 'view');
  const writes: string[] = [];
  const note = (r: { method(): string; url(): string }) => {
    if (r.method() !== 'GET' && new URL(r.url()).pathname.startsWith('/api/linked-views')) writes.push(`${r.method()} ${new URL(r.url()).pathname}`);
  };
  member.on('request', note);
  await open(member, copyPage);
  await expect(dbBlocks(member).getByTestId('db-embed-title')).toHaveText('Kaynağın ayarı', { timeout: 15_000 });
  const menu = await blockMenu(member, dbBlocks(member));
  await menu.getByRole('menuitem', { name: 'Sil' }).click();
  await expect(dbBlocks(member)).toHaveCount(0);
  await expect.poll(async () => (await databaseBlocks(copyPage)).length, { timeout: 10_000 }).toBe(0);
  member.off('request', note);
  // Neither a copy nor a delete was asked for: the link is not this block's.
  expect(writes).toEqual([]);
  const still = await apiIn<{ link: Link }>(owner, 'GET', `/api/linked-views/${made.link.id}?database=${views}`);
  expect(still.link.views[0]!.name).toBe('Kaynağın ayarı');
});

test('deleting the linked block and reloading leaves no link row', async () => {
  const host = await newPage('Silinecek bağlantı');
  await open(owner, host);
  await slash(owner, 'bağlantılı', 'Bağlantılı görünüm');
  await owner.keyboard.type('görünümler');
  const posted = linksPosted(owner);
  await owner.getByTestId('linked-view-picker').locator(`[role="option"][data-page-id="${views}"]`).click();
  const link = ((await (await posted).json()) as { link: Link }).link;
  await expect(dbBlocks(owner).getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  const menu = await blockMenu(owner, dbBlocks(owner));
  const deleted = owner.waitForResponse((r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === `/api/linked-views/${link.id}` && r.ok());
  await menu.getByRole('menuitem', { name: 'Sil' }).click();
  await deleted;
  await owner.reload();
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(dbBlocks(owner)).toHaveCount(0);
  const gone = await owner.evaluate(async (path) => (await fetch(path)).status, `/api/linked-views/${link.id}?database=${views}`);
  expect(gone).toBe(404);
  // The database itself is untouched.
  expect((await apiIn<{ database: { trashed: boolean } }>(owner, 'GET', `/api/databases/${views}`)).database.trashed).toBe(false);
});

test('a pasted linked block on another page gets its own copy when the owner opens it; a member with view on the host sees the source settings and writes nothing', async () => {
  const source = await newPage('Kaynak sayfa');
  const target = await newPage('Hedef sayfa');
  const made = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host: source, block: crypto.randomUUID(), database: views });
  await apiIn(owner, 'PATCH', `/api/linked-views/${made.link.id}`, { ops: [{ op: 'update', id: made.link.views[0]!.id, patch: { name: 'Kaynağın görünümü' } }] });
  // What a paste of the block leaves in the other page: the same props under a new block id.
  await apiIn(owner, 'PUT', `/api/pages/${target}/content`, { mode: 'replace', blocks: [{ type: 'database', props: { databaseId: views, linkId: made.link.id } }] });
  await shareWith(source, 'view');
  await shareWith(target, 'view');
  await shareWith(views, 'view');
  let memberPosts = 0;
  member.on('request', (r) => {
    if (r.method() !== 'GET' && /\/api\/linked-views/.test(r.url())) memberPosts++;
  });
  await open(member, target);
  await expect(dbBlocks(member).getByTestId('db-embed-title')).toHaveText('Kaynağın görünümü', { timeout: 15_000 });
  await expect(dbBlocks(member).getByTestId('db-table')).toBeVisible();
  // A copy request would have been sent by now (review M9).
  await networkQuiet(member);
  expect(memberPosts).toBe(0);
  expect((await databaseBlocks(target))[0]!.props.linkId).toBe(made.link.id);
  // The owner (edit on the page) opens it: one copy, then one linkId write.
  const posted = linksPosted(owner);
  await open(owner, target);
  const copy = ((await (await posted).json()) as { link: Link }).link;
  expect(copy.id).not.toBe(made.link.id);
  expect(copy.host).toBe(target);
  expect(copy.views[0]!.name).toBe('Kaynağın görünümü');
  await expect.poll(async () => (await databaseBlocks(target))[0]?.props.linkId, { timeout: 10_000 }).toBe(copy.id);
  await expect(dbBlocks(owner).getByTestId('db-embed-title')).toHaveText('Kaynağın görünümü');
});

test('a simple table turns into a database with its header as properties', async () => {
  const host = await newPage('Tablo sayfası');
  await apiIn(owner, 'PUT', `/api/pages/${host}/content`, { mode: 'replace', markdown: ['| Ad | Rol | Şehir |', '| --- | --- | --- |', '| Ayşe | **Tasarım** | İzmir |', '| Bora | Yazılım | Ankara |'].join('\n') });
  await open(owner, host);
  const table = bodyOf(owner).locator('.bn-block-content[data-content-type="table"]');
  await expect(table).toHaveCount(1);
  const menu = await blockMenu(owner, table);
  const imported = owner.waitForResponse((r) => r.request().method() === 'POST' && /\/rows\/import$/.test(new URL(r.url()).pathname) && r.ok());
  await menu.getByRole('menuitem', { name: 'Veritabanına dönüştür' }).click();
  await imported;
  await expect(dbBlocks(owner).getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await expect(table).toHaveCount(0);
  // The body's D1 copy follows the room within a second (e2e timing).
  await expect.poll(async () => (await databaseBlocks(host)).length, { timeout: 10_000 }).toBe(1);
  const [block] = await databaseBlocks(host);
  const db = await apiIn<{ database: { schema: { properties: { id: string; name: string; type: string }[] } } }>(owner, 'GET', `/api/databases/${block!.props.databaseId}`);
  expect(db.database.schema.properties.map((p) => [p.name, p.type])).toEqual([['Ad', 'title'], ['Rol', 'rich_text'], ['Şehir', 'rich_text']]);
  const rows = dbBlocks(owner).locator('tbody tr[data-row]');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Ayşe');
  // The cell's inline content is kept as rich text: bold stays bold.
  const rol = db.database.schema.properties.find((p) => p.name === 'Rol')!.id;
  const answer = await apiIn<{ rows: { title: string; values: Record<string, { text: string; styles: Record<string, unknown> }[]> }[] }>(owner, 'POST', `/api/databases/${block!.props.databaseId}/query`, {});
  expect(answer.rows.find((r) => r.title === 'Ayşe')!.values[rol]).toEqual([{ type: 'text', text: 'Tasarım', styles: { bold: true } }]);
});

test('turn into page and back', async () => {
  const host = await newPage('Çevrilen sayfa');
  const made = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: host }, title: 'Çevrilen tablo', inline: true });
  await open(owner, host);
  await expect(dbBlocks(owner).getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  let menu = await blockMenu(owner, dbBlocks(owner));
  const toPage = owner.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/databases/${made.page.id}/placement`) && r.ok());
  await menu.getByRole('menuitem', { name: 'Tam sayfaya çevir' }).click();
  await toPage;
  const sub = bodyOf(owner).getByTestId('subpage-block');
  await expect(sub).toHaveCount(1);
  await expect(dbBlocks(owner)).toHaveCount(0);
  // The database lives on: the server swapped its block, nobody deleted it.
  expect((await apiIn<{ database: { inline: boolean; trashed: boolean } }>(owner, 'GET', `/api/databases/${made.page.id}`)).database).toMatchObject({ inline: false, trashed: false });
  menu = await blockMenu(owner, sub);
  const back = owner.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/databases/${made.page.id}/placement`) && r.ok());
  await menu.getByRole('menuitem', { name: 'Satır içine çevir' }).click();
  await back;
  await expect(dbBlocks(owner).getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await expect(sub).toHaveCount(0);
  expect((await apiIn<{ database: { inline: boolean; trashed: boolean } }>(owner, 'GET', `/api/databases/${made.page.id}`)).database).toMatchObject({ inline: true, trashed: false });
});

test('two blocks of one database on a page open one live socket (F22)', async () => {
  const host = await newPage('İki blok');
  const made = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: host }, title: 'Ortak kaynak', inline: true, subpage_block: false });
  const link = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host, block: crypto.randomUUID(), database: made.page.id });
  await apiIn(owner, 'PUT', `/api/pages/${host}/content`, {
    mode: 'replace',
    blocks: [
      { type: 'database', props: { databaseId: made.page.id, linkId: '' } },
      { id: link.link.block, type: 'database', props: { databaseId: made.page.id, linkId: link.link.id } },
    ],
  });
  const sockets: string[] = [];
  const listen = (ws: { url(): string }) => {
    if (new URL(ws.url()).pathname === `/api/databases/${made.page.id}/live`) sockets.push(ws.url());
  };
  owner.on('websocket', listen);
  await open(owner, host);
  await expect(dbBlocks(owner)).toHaveCount(2);
  await expect(dbBlocks(owner).getByTestId('db-table')).toHaveCount(2, { timeout: 15_000 });
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  // Both blocks have read their rows: a second socket would be open by now (review M9).
  await networkQuiet(owner);
  owner.off('websocket', listen);
  expect(sockets).toHaveLength(1);
});

test("duplicating the page copies the linked view's settings, not shares them", async () => {
  const host = await newPage('Çoğaltılan özet');
  const link = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host, block: crypto.randomUUID(), database: views });
  await apiIn(owner, 'PATCH', `/api/linked-views/${link.link.id}`, { ops: [{ op: 'update', id: link.link.views[0]!.id, patch: { name: 'Özet görünümü' } }] });
  await apiIn(owner, 'PUT', `/api/pages/${host}/content`, { mode: 'replace', blocks: [{ id: link.link.block, type: 'database', props: { databaseId: views, linkId: link.link.id } }] });
  const copy = (await apiIn<{ page: { id: string } }>(owner, 'POST', `/api/pages/${host}/duplicate`, {})).page.id;
  const [block] = await databaseBlocks(copy);
  expect(block!.props.linkId).not.toBe(link.link.id);
  await open(owner, copy);
  await expect(dbBlocks(owner).getByTestId('db-embed-title')).toHaveText('Özet görünümü', { timeout: 15_000 });
  // Renaming the copy's view leaves the original's.
  const own = await apiIn<{ link: Link }>(owner, 'GET', `/api/linked-views/${block!.props.linkId}?database=${views}`);
  await apiIn(owner, 'PATCH', `/api/linked-views/${own.link.id}`, { ops: [{ op: 'update', id: own.link.views[0]!.id, patch: { name: 'Kopyanın görünümü' } }] });
  const original = await apiIn<{ link: Link }>(owner, 'GET', `/api/linked-views/${link.link.id}?database=${views}`);
  expect(original.link.views[0]!.name).toBe('Özet görünümü');
});

test('a form view in a linked block says it takes answers on its database, with "Kaynağı aç" (N1, P5-R68)', async () => {
  const host = await newPage('Bağlı form sayfası');
  const made = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host, block: crypto.randomUUID(), database: views });
  await apiIn(owner, 'PATCH', `/api/linked-views/${made.link.id}`, { ops: [{ op: 'add', view: { type: 'form', name: 'Bağlı form' } }] });
  await apiIn(owner, 'PUT', `/api/pages/${host}/content`, { mode: 'replace', blocks: [{ id: made.link.block, type: 'database', props: { databaseId: views, linkId: made.link.id } }] });
  await open(owner, host);
  const block = dbBlocks(owner);
  await expect(block.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await block.getByRole('tab', { name: 'Bağlı form' }).click();
  const note = block.getByTestId('db-form-on-source');
  await expect(note).toContainText('Bu form yanıtları kendi veritabanında alır.');
  await expect(note.getByRole('link', { name: 'Kaynağı aç' })).toHaveAttribute('href', `/p/${views}`);
  await expect(block.locator('form')).toHaveCount(0);
});

test("a linked block whose link is gone shows its reader only the source in the settings menu (N2)", async () => {
  const host = await newPage('Kayıp bağlantı sayfası');
  const made = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host, block: crypto.randomUUID(), database: views });
  await apiIn(owner, 'PUT', `/api/pages/${host}/content`, { mode: 'replace', blocks: [{ id: made.link.block, type: 'database', props: { databaseId: views, linkId: made.link.id } }] });
  await apiIn(owner, 'DELETE', `/api/linked-views/${made.link.id}?block=${made.link.block}&host=${host}`);
  await shareWith(host, 'view');
  await shareWith(views, 'view');
  await open(member, host);
  const block = dbBlocks(member);
  // The read-only fallback: the database's own first view.
  await expect(block.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await block.getByTestId('db-view-settings').click();
  await member.getByRole('menuitem', { name: 'Veritabanı ayarları' }).click();
  const menu = member.getByRole('menu', { name: 'Veritabanı ayarları' });
  await expect(menu.getByRole('menuitem')).toHaveText([`Kaynak: ${VIEWS_DB_TITLE}`]);
  await member.keyboard.press('Escape');
});

test('a calendar view in a linked block shows its rows by their date and keeps the source untouched (Task 13 in a linked view)', async () => {
  const host = await newPage('Bağlı takvim sayfası');
  const schema = await apiIn<{ database: { schema: { properties: { id: string; name: string }[] }; views: unknown[] } }>(owner, 'GET', `/api/databases/${views}`);
  const tarih = schema.database.schema.properties.find((p) => p.name === 'Tarih')!.id;
  const made = await apiIn<{ link: Link }>(owner, 'POST', '/api/linked-views', { host, block: crypto.randomUUID(), database: views });
  await apiIn(owner, 'PATCH', `/api/linked-views/${made.link.id}`, { ops: [{ op: 'add', view: { type: 'calendar', name: 'Bağlı takvim', calendar: { date_property: tarih } } }] });
  await apiIn(owner, 'PUT', `/api/pages/${host}/content`, { mode: 'replace', blocks: [{ id: made.link.block, type: 'database', props: { databaseId: views, linkId: made.link.id } }] });
  await open(owner, host);
  const block = dbBlocks(owner);
  await expect(block.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  const queried = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${views}/query` && r.ok());
  await block.getByRole('tab', { name: 'Bağlı takvim' }).click();
  // The calendar's read goes through the link (its own view set).
  expect(((await queried).request().postDataJSON() as { link?: string }).link).toBe(made.link.id);
  await expect(block.getByTestId('cal-grid')).toBeVisible({ timeout: 15_000 });
  await expect(block.getByTestId('cal-event').first()).toBeVisible();
  await expect(block.getByTestId('db-embed-title')).toHaveText('Bağlı takvim');
  // The database's own views gained nothing.
  expect((await apiIn<{ database: { views: unknown[] } }>(owner, 'GET', `/api/databases/${views}`)).database.views).toEqual(schema.database.views);
});

test('an inline database of 40 rows shows 25 and "Daha fazla yükle", in a block of bounded height (P5-R83 I1)', async () => {
  const host = await newPage('Uzun satır içi');
  const made = await apiIn<{ page: { id: string }; database: { views: { load_limit: number | null }[] } }>(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: host }, title: 'Kırk satır', inline: true });
  expect(made.database.views.map((v) => v.load_limit)).toEqual([25]);
  const id = made.page.id;
  for (let i = 0; i < 40; i += 20) await apiIn(owner, 'POST', `/api/databases/${id}/rows`, { rows: Array.from({ length: 20 }, (_, k) => ({ title: `Satır ${i + k + 1}` })) });
  // The block lands in the host's body after the create's answer.
  await expect.poll(async () => (await databaseBlocks(host)).length, { timeout: 15_000 }).toBe(1);
  await open(owner, host);
  const block = dbBlocks(owner);
  const rows = block.locator('tr[data-row]');
  await expect(rows).toHaveCount(25, { timeout: 15_000 });
  await expect(block.getByTestId('db-load-more')).toBeVisible();
  // No placeholder for the 15 rows not loaded: the block is about 25 rows high, not 40.
  await expect(block.locator('tr.db-placeholder')).toHaveCount(0);
  const tall = await block.getByTestId('db-table').evaluate((el) => el.getBoundingClientRect().height);
  expect(tall).toBeLessThan(26 * 40 + 200);
  // "Daha fazla yükle" reads the rest.
  await block.getByTestId('db-load-more').click();
  await expect(block.getByTestId('db-load-more')).toHaveCount(0);
  // The table draws the rows near the screen: the 40th is there once scrolled to.
  const last = rows.filter({ has: owner.locator('th[data-property="title"] [data-testid="db-cell-value"]', { hasText: /^Satır 40$/ }) });
  await expect(async () => {
    await rows.last().scrollIntoViewIfNeeded();
    await expect(last).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
});

test('app shortcuts work with the focus inside a database block (⌘\\ folds the sidebar; review M3)', async () => {
  const host = await newPage('Kısayol sayfası');
  await apiIn(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: host }, title: 'Kısayol tablosu', inline: true });
  await expect.poll(async () => (await databaseBlocks(host)).length, { timeout: 15_000 }).toBe(1);
  await open(owner, host);
  const block = dbBlocks(owner);
  await expect(block.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  const sidebar = owner.getByTestId('sidebar');
  await expect(sidebar).toBeVisible();
  // Focus on a control inside the block (its "Yeni" button), then the shell's ⌘/Ctrl+\.
  await block.getByTestId('db-add-row').focus();
  await owner.keyboard.press('ControlOrMeta+Backslash');
  await expect(sidebar).toHaveCount(0);
  await owner.keyboard.press('ControlOrMeta+Backslash');
  await expect(sidebar).toBeVisible();
});
