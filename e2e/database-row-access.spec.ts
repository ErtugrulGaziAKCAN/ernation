import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, joinViaUi, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 5b Task 8: row access through a person property. The owner sets Sorumlu's "Satır erişimi" to
// "Düzenleyebilir" in the property menu; a member who may only view the database edits the Durum of
// the row assigned to them and not another row's; removed from Sorumlu, their cells are read-only
// again within 2 s (the live socket); a guest assigned to a row opens it by link, sees the row page
// and nothing of the database around it (breadcrumb, share menu, the database's own URL).

const GUEST = { email: 'satir-misafir@ernation.test', name: 'Satır Misafiri', password: 'e2e-sifre-satir-1' };
const EXPECTED = [
  /^(owner|member|guest) 401 GET \/auth\/me$/,
  // The guest opens the database by its address: not found, as for a page that never existed.
  /^guest 404 GET \/api\/(pages|databases)\/[0-9a-f-]{36}(\/\w+)?$/,
  /^guest 404 GET \/api\/databases\/[0-9a-f-]{36}\/live$/,
];
const { watch, errors, unexpected } = createWatch(EXPECTED);

test.describe.configure({ mode: 'serial' });

type Prop = { id: string; name: string; type: string; config: Record<string, unknown> };
type Db = { page: { id: string }; database: { schema: { properties: Prop[] } } };

let contexts: BrowserContext[] = [];
let owner: Page;
let member: Page;
let guest: Page;
let db = '';
let sorumlu = '';
let durum = '';
let memberId = '';
let guestId = '';
let rowMine = '';
let rowOther = '';
let rowGuest = '';

const cell = (page: Page, rowId: string, prop: string) => page.locator(`tr[data-row="${rowId}"] [data-property="${prop}"]`);
const schemaSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/schema` && r.ok());
async function openDb(page: Page) {
  await page.goto(`/p/${db}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('db-table')).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const open = async (who: string) => {
    const ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
    contexts.push(ctx);
    const page = await ctx.newPage();
    watch(page, who);
    return page;
  };
  owner = await open('owner');
  member = await open('member');
  guest = await open('guest');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  const ownerId = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  // A closed teamspace: the member and the guest have nothing there but what is shared or granted.
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Satır Erişimi Ekibi', access: 'closed' })).teamspace.id;
  const created = await apiIn<Db>(owner, 'POST', '/api/databases', {
    parent: { kind: 'teamspace', id: ts },
    title: 'Satır Görevleri',
    properties: [
      { name: 'Durum', type: 'select', config: { options: [{ name: 'Yapılacak', color: 'gray' }, { name: 'Sürüyor', color: 'blue' }] } },
      { name: 'Sorumlu', type: 'people' },
    ],
  });
  db = created.page.id;
  const prop = (name: string) => created.database.schema.properties.find((p) => p.name === name)!.id;
  sorumlu = prop('Sorumlu');
  durum = prop('Durum');
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'view' });
  // A guest needs a page to be invited to; the invite page is unrelated to the database.
  const invitePage = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'private', id: ownerId }, title: 'Davet sayfası' })).page.id;
  const { url } = await apiIn<{ url: string }>(owner, 'PUT', `/api/pages/${invitePage}/share`, { principal: GUEST.email, level: 'view' });
  await guest.goto('/login');
  await joinViaUi(guest, url, GUEST);
  guestId = (await apiIn<{ user: { id: string } }>(guest, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  for (const c of contexts) await c.close();
  contexts = [];
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('the owner sets Sorumlu to "Düzenleyebilir" in the property menu', async () => {
  await openDb(owner);
  await owner.getByRole('button', { name: 'Alanı düzenle: Sorumlu', exact: true }).click();
  const menu = owner.getByRole('dialog', { name: 'Alanı düzenle' });
  const select = menu.getByTestId('people-row-access').getByRole('combobox');
  await expect(select).toHaveValue('');
  const done = schemaSaved(owner);
  await select.selectOption({ label: 'Düzenleyebilir' });
  await done;
  await expect(select).toHaveValue('edit');
  const props = (await apiIn<Db>(owner, 'GET', `/api/databases/${db}`)).database.schema.properties;
  expect(props.find((p) => p.id === sorumlu)!.config.row_access).toBe('edit');
  await owner.keyboard.press('Escape');
  const rows = (
    await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/rows`, {
      rows: [
        { title: 'Benim satırım', values: { [sorumlu]: [memberId] } },
        { title: 'Başkasının satırı', values: {} },
        { title: 'Misafirin satırı', values: { [sorumlu]: [guestId] } },
      ],
    })
  ).rows;
  [rowMine, rowOther, rowGuest] = rows.map((r) => r.id) as [string, string, string];
});

test('a member with view edits the Durum of their row, and cannot edit another row’s', async () => {
  await openDb(member);
  await expect(cell(member, rowMine, durum).locator('.db-cell-button')).toHaveCount(1);
  await expect(cell(member, rowOther, durum).locator('.db-cell-button')).toHaveCount(0);
  await expect(cell(member, rowOther, durum).locator('.db-cell-static')).toHaveCount(1);
  // The member sees no way to change the schema: no "Satır erişimi" either.
  await expect(member.getByTestId('db-add-property')).toHaveCount(0);
  const written = member.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/pages/${rowMine}/properties` && r.ok());
  await cell(member, rowMine, durum).getByTestId('db-cell-value').click();
  await member.getByRole('listbox', { name: 'Durum' }).getByRole('option', { name: 'Sürüyor' }).click();
  await written;
  await expect(cell(member, rowMine, durum)).toContainText('Sürüyor');
  const rows = await apiIn<{ rows: { id: string; values: Record<string, unknown> }[] }>(owner, 'POST', `/api/databases/${db}/query`, { page_size: 10 });
  expect(rows.rows.find((r) => r.id === rowOther)!.values[durum] ?? null).toBeNull();
});

test('removed from Sorumlu, the member’s cells are read-only again within 2 s', async () => {
  await expect(cell(member, rowMine, durum).locator('.db-cell-button')).toHaveCount(1);
  await apiIn(owner, 'PATCH', `/api/pages/${rowMine}/properties`, { values: { [sorumlu]: [] } });
  await expect(cell(member, rowMine, durum).locator('.db-cell-button')).toHaveCount(0, { timeout: 2000 });
  await expect(cell(member, rowMine, durum).locator('.db-cell-static')).toHaveCount(1);
});

test('a guest assigned to a row opens it by link and sees the row only', async () => {
  await guest.goto(`/p/${rowGuest}`);
  await expect(guest.getByTestId('row-properties')).toBeVisible({ timeout: 15_000 });
  await expect(guest.getByTestId('page-title')).toHaveText('Misafirin satırı');
  // The breadcrumb names the row alone: neither the database nor its teamspace.
  await expect(guest.locator('.breadcrumb .crumb-label')).toHaveText(['Misafirin satırı']);
  await expect(guest.locator('.breadcrumb')).not.toContainText('Satır Görevleri');
  await expect(guest.locator('.breadcrumb')).not.toContainText('Satır Erişimi Ekibi');
  // The share menu: read-only, the row's access line, no teamspace and no "inherited from" line.
  await guest.getByTestId('topbar').getByRole('button', { name: 'Paylaş', exact: true }).click();
  const menu = guest.getByRole('dialog', { name: 'Paylaş' });
  await expect(menu.getByTestId('share-list')).toBeVisible();
  await expect(menu.getByTestId('share-row-access-line')).toHaveText(/“Sorumlu” alanındaki kişiler.*Düzenleyebilir/);
  await expect(menu.getByTestId('share-inherit')).toHaveCount(0);
  await expect(menu.getByText('Satır Erişimi Ekibi')).toHaveCount(0);
  await expect(menu.getByText('Satır Görevleri')).toHaveCount(0);
  await expect(menu.getByText('Çalışma alanındaki herkes')).toHaveCount(0);
  await expect(menu.getByRole('combobox', { name: 'Kişi ya da e-posta ekleyin' })).toHaveCount(0);
  await expect(menu.getByTestId('share-row')).toHaveCount(1);
  await expect(menu.getByTestId('share-row')).toContainText('(Siz)');
  await guest.keyboard.press('Escape');
  // The database's own address is "not found".
  const gone = guest.waitForResponse((r) => new URL(r.url()).pathname === `/api/pages/${db}` && r.status() === 404);
  await guest.goto(`/p/${db}`);
  await gone;
  await expect(guest.getByTestId('database-view')).toHaveCount(0);
  await expect(guest.getByTestId('db-table')).toHaveCount(0);
  await expect(guest.getByText('Satır Görevleri')).toHaveCount(0);
});
