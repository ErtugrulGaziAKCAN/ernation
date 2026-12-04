import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, pageIdOf, row, sidebar, signInViaUi } from './helpers';

// Plan 4 Task 10: the database page. A minimal table edited in place ("Yeni", cells of every
// common type, live updates for a second person), a row opened as a page (properties above its
// body), row addresses (/p/GOREV-1 becomes /p/<uuid>, P4-R39), pages under a row reached through
// the row (P4-R35) and a viewer's read-only table. createWatch fails the run on any console error,
// Content-Security-Policy violation (P4-R36) or unexpected ≥ 400 answer.

// GOREV-99 is an address no row has (its resolve answers 404).
const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/, /^owner 404 GET \/api\/resolve\/GOREV-99$/]);

test.describe.configure({ mode: 'serial' });

type Prop = { id: string; name: string; type: string };
type Db = { page: { id: string; title: string }; database: { schema: { properties: Prop[] } } };

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
let memberId = '';

const cell = (page: Page, rowId: string, propId: string): Locator => page.locator(`tr[data-row="${rowId}"] [data-property="${propId}"]`);
const valueOf = (page: Page, rowId: string, propId: string) => cell(page, rowId, propId).getByTestId('db-cell-value');
const propId = (db: Db, name: string) => db.database.schema.properties.find((p) => p.name === name)!.id;
const saved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/api\/pages\/[^/]+\/properties$/.test(new URL(r.url()).pathname) && r.ok());

async function newDatabase(page: Page, title: string, parent: { kind: string; id: string }, properties: { name: string; type: string; config?: object }[]): Promise<Db> {
  return apiIn<Db>(page, 'POST', '/api/databases', { parent, title, properties });
}

async function openDb(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('db-table')).toBeVisible();
}

/** The live socket of the open database is up (its open is what the store waits for before notices count). */
const liveSocket = (page: Page) => page.waitForEvent('websocket', (ws) => /\/api\/databases\/[^/]+\/live$/.test(ws.url()));

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Veritabanı Ekibi', access: 'open' })).teamspace.id;
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('"/Veritabanı" creates a full-page database under the page and opens it', async () => {
  const parent = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'Proje sayfası' })).page.id;
  await owner.goto(`/p/${parent}`);
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await owner.getByTestId('editor-body').click();
  await owner.keyboard.type('/');
  const menu = owner.getByTestId('suggestion-menu');
  await expect(menu).toBeVisible();
  await owner.keyboard.type('veritaban');
  await expect(menu.getByRole('option').first()).toContainText('Veritabanı - Tam sayfa');
  const made = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/databases' && r.ok());
  await owner.keyboard.press('Enter');
  const id = ((await (await made).json()) as { page: { id: string } }).page.id;
  const sub = owner.getByTestId('editor-body').getByTestId('subpage-block');
  await expect(sub).toHaveCount(1);
  // The room appends no block of its own (subpage_block: false): it stays one.
  await owner.waitForTimeout(1500);
  await expect(sub).toHaveCount(1);
  const page = await apiIn<{ page: { kind: string; parent_id: string } }>(owner, 'GET', `/api/pages/${id}`);
  expect(page.page).toMatchObject({ kind: 'database', parent_id: parent });
  // Its title property is "Ad" (the interface language's name).
  const db = await apiIn<{ database: { schema: { properties: Prop[] } } }>(owner, 'GET', `/api/databases/${id}`);
  expect(db.database.schema.properties.map((p) => p.name)).toEqual(['Ad']);
  await sub.click();
  await expect.poll(() => pageIdOf(owner)).toBe(id);
  await expect(owner.getByTestId('database-view')).toBeVisible();
  await expect(owner.getByTestId('db-empty')).toBeVisible();
});

test('add a row, type a title, set Sayı, Seçim (new option), Tarih, Onay kutusu, Kişi; reload keeps them', async () => {
  const db = await newDatabase(owner, 'Görev Listesi', { kind: 'teamspace', id: ts }, [
    { name: 'Sayı', type: 'number' },
    { name: 'Seçim', type: 'select' },
    { name: 'Tarih', type: 'date' },
    { name: 'Onay kutusu', type: 'checkbox' },
    { name: 'Kişi', type: 'people' },
  ]);
  await openDb(owner, db.page.id);
  await expect(owner.getByTestId('db-empty')).toHaveText('Henüz satır yok. Eklemek için “Yeni”ye tıklayın.');

  const created = owner.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/databases/${db.page.id}/rows/from-template`) && r.ok());
  await owner.getByTestId('db-new-row').click();
  const rowId = ((await (await created).json()) as { rows: { id: string }[] }).rows[0]!.id;
  // The new row's title is a field already.
  const title = cell(owner, rowId, 'title').getByTestId('db-cell-input');
  await expect(title).toBeFocused();
  let write = saved(owner);
  await owner.keyboard.type('İlk görev');
  await owner.keyboard.press('Enter');
  await write;

  write = saved(owner);
  await valueOf(owner, rowId, propId(db, 'Sayı')).click();
  await owner.keyboard.type('42,5');
  await owner.keyboard.press('Enter');
  await write;

  await valueOf(owner, rowId, propId(db, 'Seçim')).click();
  const options = owner.getByRole('dialog', { name: 'Seçim' });
  await options.getByRole('combobox', { name: 'Seçenek ara ya da oluştur' }).fill('Acil');
  write = saved(owner);
  await options.getByRole('option', { name: 'Oluştur: Acil' }).click();
  await write;
  await expect(options).toHaveCount(0);

  await valueOf(owner, rowId, propId(db, 'Tarih')).click();
  const picker = owner.getByRole('dialog', { name: 'Tarih' });
  await picker.getByLabel('Tarih', { exact: true }).fill('2026-12-15');
  write = saved(owner);
  await owner.keyboard.press('Escape');
  await write;

  write = saved(owner);
  await valueOf(owner, rowId, propId(db, 'Onay kutusu')).check();
  await write;

  await valueOf(owner, rowId, propId(db, 'Kişi')).click();
  const people = owner.getByRole('dialog', { name: 'Kişi' });
  write = saved(owner);
  await people.getByRole('option', { name: MEMBER.name, exact: true }).click();
  await write;
  await owner.keyboard.press('Escape');

  const check = async () => {
    await expect(valueOf(owner, rowId, 'title')).toHaveText('İlk görev');
    await expect(valueOf(owner, rowId, propId(db, 'Sayı'))).toHaveText('42,5');
    await expect(valueOf(owner, rowId, propId(db, 'Seçim'))).toHaveText('Acil');
    await expect(valueOf(owner, rowId, propId(db, 'Tarih'))).toHaveText('15 Aralık 2026');
    await expect(valueOf(owner, rowId, propId(db, 'Onay kutusu'))).toBeChecked();
    await expect(valueOf(owner, rowId, propId(db, 'Kişi')).locator('.db-person-name')).toHaveText(MEMBER.name);
  };
  await check();
  await owner.reload();
  await expect(owner.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await check();
});

test('the second person sees a value change within 2 s without reloading', async () => {
  const db = await newDatabase(owner, 'Canlı Tablo', { kind: 'teamspace', id: ts }, [{ name: 'Puan', type: 'number' }]);
  await apiIn(owner, 'PUT', `/api/pages/${db.page.id}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  const [made] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db.page.id}/rows`, { rows: [{ title: 'Ortak satır', values: { [propId(db, 'Puan')]: 1 } }] })).rows;
  const socket = liveSocket(member);
  await openDb(member, db.page.id);
  await socket;
  await expect(valueOf(member, made!.id, propId(db, 'Puan'))).toHaveText('1');
  await openDb(owner, db.page.id);

  const write = saved(owner);
  await valueOf(owner, made!.id, propId(db, 'Puan')).click();
  await owner.keyboard.type('7');
  await owner.keyboard.press('Enter');
  await write;
  await expect(valueOf(member, made!.id, propId(db, 'Puan'))).toHaveText('17', { timeout: 2_000 });
});

test('open a row: properties above the body; edit a property and the body', async () => {
  const db = await newDatabase(owner, 'Satır Sayfaları', { kind: 'teamspace', id: ts }, [
    { name: 'Durum notu', type: 'rich_text' },
    { name: 'Adet', type: 'number' },
  ]);
  const [made] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db.page.id}/rows`, { rows: [{ title: 'Açılacak satır' }] })).rows;
  await openDb(owner, db.page.id);
  const tr = owner.locator(`tr[data-row="${made!.id}"]`);
  await tr.hover();
  // "Aç" opens the row as the view says: a side peek by default (Plan 5 Task 9); "Tam sayfa olarak aç" the row page.
  await tr.getByTestId('db-open-row').click();
  await expect(owner.getByTestId('peek').getByTestId('page-title')).toHaveText('Açılacak satır');
  await owner.getByTestId('peek').getByTestId('peek-full').click();
  await expect.poll(() => pageIdOf(owner)).toBe(made!.id);
  await expect(owner.getByTestId('page-title')).toHaveText('Açılacak satır');

  const props = owner.getByTestId('row-properties');
  await expect(props).toBeVisible();
  // The list sits above the body, an empty value reads "Boş".
  const [propsBox, bodyBox] = [await props.boundingBox(), await owner.getByTestId('page-body').boundingBox()];
  expect(propsBox!.y + propsBox!.height).toBeLessThanOrEqual(bodyBox!.y + 1);
  const adet = props.locator(`[data-property="${propId(db, 'Adet')}"]`).getByTestId('db-cell-value');
  await expect(adet).toHaveText('Boş');

  let write = saved(owner);
  await adet.click();
  await owner.keyboard.type('3');
  await owner.keyboard.press('Enter');
  await write;
  await expect(adet).toHaveText('3');

  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await owner.getByTestId('editor-body').click();
  await owner.keyboard.type('Satırın gövdesi');
  await expect(owner.getByTestId('editor-body')).toContainText('Satırın gövdesi');

  await owner.reload();
  await expect(owner.getByTestId('row-properties').locator(`[data-property="${propId(db, 'Adet')}"]`).getByTestId('db-cell-value')).toHaveText('3', { timeout: 15_000 });
  await expect(owner.getByTestId('editor-body')).toContainText('Satırın gövdesi', { timeout: 15_000 });
  // The breadcrumb: the database's chain, then the row.
  await expect(owner.locator('.breadcrumb .crumb-label')).toHaveText(['Veritabanı Ekibi', 'Satır Sayfaları', 'Açılacak satır']);
});

test('/p/GOREV-1 opens that row and the address becomes /p/<uuid>; one tab, one recents entry', async () => {
  const db = await newDatabase(owner, 'Görevler', { kind: 'teamspace', id: ts }, [{ name: 'Kimlik', type: 'unique_id', config: { prefix: 'GOREV' } }]);
  const [first] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db.page.id}/rows`, { rows: [{ title: 'Birinci görev' }, { title: 'İkinci görev' }] })).rows;
  const ctx = await owner.context().browser()!.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 }, storageState: await ownerCtx.storageState() });
  const fresh = await ctx.newPage();
  watch(fresh, 'owner');
  // A fresh window: no tabs or recents of its own yet.
  await fresh.goto('/');
  await expect(sidebar(fresh)).toBeVisible({ timeout: 15_000 });
  await fresh.evaluate(() => {
    localStorage.removeItem('ern.tabs');
    localStorage.removeItem('ern.recents');
  });
  await fresh.goto('/p/GOREV-1');
  await expect.poll(() => new URL(fresh.url()).pathname).toBe(`/p/${first!.id}`);
  await expect(fresh.getByTestId('page-title')).toHaveText('Birinci görev');
  await expect(fresh.getByTestId('tab')).toHaveCount(1);
  const stored = await fresh.evaluate(() => ({ tabs: localStorage.getItem('ern.tabs') ?? '', recents: localStorage.getItem('ern.recents') ?? '' }));
  expect(stored.tabs).not.toContain('GOREV');
  expect(stored.recents).not.toContain('GOREV');
  expect((JSON.parse(stored.recents) as { ids: string[] }).ids.filter((id) => id === first!.id)).toHaveLength(1);
  // An address no row has: not found, and the sidebar still leads away.
  await fresh.goto('/p/GOREV-99');
  await expect(fresh.getByTestId('page-not-found')).toBeVisible();
  expect(new URL(fresh.url()).pathname).toBe('/p/GOREV-99');
  await sidebar(fresh).getByRole('button', { name: 'Ana sayfa', exact: true }).click();
  await expect(fresh.getByTestId('home-view')).toBeVisible();
  await expect.poll(() => new URL(fresh.url()).pathname).toBe('/');
  await ctx.close();
});

test('a page under a row is not in the sidebar; its page opens with a breadcrumb through the row', async () => {
  const db = await newDatabase(owner, 'Toplantılar', { kind: 'teamspace', id: ts }, []);
  const [made] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db.page.id}/rows`, { rows: [{ title: 'Pazartesi toplantısı' }] })).rows;
  const child = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'page', id: made!.id }, title: 'Karar notları' })).page.id;
  await owner.goto(`/p/${child}`);
  await expect(owner.getByTestId('page-title')).toHaveText('Karar notları', { timeout: 15_000 });
  await expect(row(owner, 'Karar notları')).toHaveCount(0);
  await expect(row(owner, 'Pazartesi toplantısı')).toHaveCount(0);
  await expect(owner.locator('.breadcrumb .crumb-label')).toHaveText(['Veritabanı Ekibi', 'Toplantılar', 'Pazartesi toplantısı', 'Karar notları']);
  // The row's crumb opens the row.
  await owner.locator('.breadcrumb .crumb', { hasText: 'Pazartesi toplantısı' }).click();
  await expect.poll(() => pageIdOf(owner)).toBe(made!.id);
  await expect(owner.getByTestId('row-properties').or(owner.getByTestId('page-body'))).toBeVisible();
});

test('a locked row is read-only in the table and on its page; the other rows stay editable (P4-R76)', async () => {
  const db = await newDatabase(owner, 'Kilit Tablosu', { kind: 'teamspace', id: ts }, [{ name: 'Puan', type: 'number' }]);
  const [open_, locked] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db.page.id}/rows`, { rows: [{ title: 'Açık' }, { title: 'Kilitli' }] })).rows;
  await apiIn(owner, 'PATCH', `/api/pages/${locked!.id}`, { locked: true });
  await apiIn(owner, 'PUT', `/api/pages/${db.page.id}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  await openDb(member, db.page.id);
  await expect(member.locator(`tr[data-row="${open_!.id}"] .db-cell-button`)).toHaveCount(2);
  await expect(member.locator(`tr[data-row="${locked!.id}"] .db-cell-button`)).toHaveCount(0);
  await expect(member.locator(`tr[data-row="${locked!.id}"] .db-cell-static`)).toHaveCount(2);
  await member.goto(`/p/${locked!.id}`);
  await expect(member.getByTestId('row-properties')).toBeVisible({ timeout: 15_000 });
  await expect(member.getByTestId('row-properties').locator('.db-cell-button')).toHaveCount(0);
});

test('a viewer sees the table read-only', async () => {
  const me = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const db = await newDatabase(owner, 'Salt Okunur Tablo', { kind: 'private', id: me }, [
    { name: 'Puan', type: 'number' },
    { name: 'Onay', type: 'checkbox' },
    { name: 'Etiket', type: 'select', config: { options: [{ name: 'Kırmızı', color: 'red' }] } },
  ]);
  await apiIn(owner, 'POST', `/api/databases/${db.page.id}/rows`, { rows: [{ title: 'Okunacak satır', values: { [propId(db, 'Puan')]: 5, [propId(db, 'Onay')]: true, [propId(db, 'Etiket')]: { name: 'Kırmızı' } } }] });
  await apiIn(owner, 'PUT', `/api/pages/${db.page.id}/share`, { principal: `u:${memberId}`, level: 'view' });
  await openDb(member, db.page.id);
  const table = member.getByTestId('db-table');
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await expect(table.getByText('Okunacak satır')).toBeVisible();
  await expect(table.locator('.db-tag')).toHaveText('Kırmızı');
  // No way to write: no "Yeni", no "+", no cell buttons; the checkbox shows its state, disabled.
  await expect(member.getByTestId('db-new-row')).toHaveCount(0);
  await expect(member.getByTestId('db-add-row')).toHaveCount(0);
  await expect(member.getByTestId('db-add-property')).toHaveCount(0);
  await expect(table.locator('.db-cell-button')).toHaveCount(0);
  await expect(table.locator('input[type="checkbox"]')).toBeDisabled();
  await expect(table.locator('input[type="checkbox"]')).toBeChecked();
  // Rows still open as pages.
  await expect(table.getByTestId('db-open-row')).toHaveCount(1);
});
