import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { seedViewsDb, VIEWS_DB_TITLE, VIEWS_PROJECTS_TITLE, VIEWS_ROWS } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 5 Task 9b: two-way relations after the fact. "Proje" of Görevler (görünümler) is one-way;
// its settings switch it two-way (Projeler (görünümler) gains the other side, filled from the
// existing links) and back (after a confirm that names the other side, which goes with its
// values); a text property becomes a two-way relation in its type change; the switch is disabled
// for a related database the reader cannot change (view only, or locked). createWatch fails the
// run on any console error or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

type Prop = { id: string; name: string; type: string; config: Record<string, unknown> };

let ctx: BrowserContext;
let owner: Page;
let db = '';
let projects = '';
let ts = '';

const schemaOf = async (id: string) => (await apiIn<{ database: { schema: { properties: Prop[] } } }>(owner, 'GET', `/api/databases/${id}`)).database.schema.properties;
const header = (name: string) => owner.getByRole('button', { name: `Alanı düzenle: ${name}`, exact: true });
const menu = () => owner.getByRole('dialog', { name: 'Alanı düzenle' });
const schemaSaved = (id: string) => owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${id}/schema` && r.ok());
const showOn = (db: string) => `${db} üzerinde göster`;

async function openDb(id: string) {
  await owner.goto(`/p/${id}`);
  await expect(owner.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(owner.getByTestId('db-table')).toBeVisible();
  await expect(owner.getByTestId('db-table').locator('tbody tr').first()).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Çift Yönlü Ekip', access: 'open' })).teamspace.id;
  ({ id: db, projects } = await seedViewsDb(owner, ts));
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('turn Proje two-way on: Projeler (görünümler) gains the partner and shows the linked tasks', async () => {
  await openDb(db);
  await header('Proje').click();
  const toggle = menu().getByRole('switch', { name: showOn(VIEWS_PROJECTS_TITLE) });
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  const saved = schemaSaved(db);
  await toggle.check();
  await saved;
  await expect(toggle).toBeChecked();
  // The other side's name (the server's: this database's title) is shown and can be renamed here.
  await expect(menu().getByRole('textbox', { name: `${VIEWS_PROJECTS_TITLE} üzerindeki adı` })).toHaveValue(VIEWS_DB_TITLE);
  await owner.keyboard.press('Escape');

  const rel = (await schemaOf(db)).find((p) => p.name === 'Proje')!;
  const partner = (await schemaOf(projects)).find((p) => p.type === 'relation')!;
  expect(partner).toMatchObject({ name: VIEWS_DB_TITLE, config: { target: db, partner: rel.id } });
  expect(rel.config.partner).toBe(partner.id);
  // Filled from the existing links: task i belongs to project i % 3.
  const rows = (await apiIn<{ rows: { id: string; title: string; values: Record<string, unknown[]> }[] }>(owner, 'POST', `/api/databases/${projects}/query`, {})).rows;
  const web = rows.find((r) => r.title === 'Web sitesi')!;
  expect(web.values[partner.id]).toHaveLength(Math.ceil(VIEWS_ROWS / 3));

  await openDb(projects);
  await expect(header(VIEWS_DB_TITLE)).toBeVisible();
  await expect(owner.locator(`tr[data-row="${web.id}"] [data-property="${partner.id}"]`).getByTestId('db-cell-value')).toContainText('Görev 1');
});

test('turn it off after the confirm: the partner disappears', async () => {
  await openDb(db);
  await header('Proje').click();
  const toggle = menu().getByRole('switch', { name: showOn(VIEWS_PROJECTS_TITLE) });
  await expect(toggle).toBeChecked();
  // The switch stays on until the confirm answers (a click, not uncheck(): the state does not change yet).
  await toggle.click();
  const confirm = owner.getByRole('dialog', { name: 'Çift yönlü ilişki' });
  await expect(confirm.getByTestId('property-confirm')).toContainText(
    `“${VIEWS_DB_TITLE}” alanı ${VIEWS_PROJECTS_TITLE} veritabanında silinecek ve değerleri gidecek. Devam edilsin mi?`,
  );
  // "Vazgeç" leaves it two-way.
  await confirm.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(toggle).toBeChecked();
  expect((await schemaOf(projects)).some((p) => p.type === 'relation')).toBe(true);

  await toggle.click();
  const saved = schemaSaved(db);
  await confirm.getByTestId('property-confirm').getByRole('button', { name: 'Kaldır', exact: true }).click();
  await saved;
  await expect(confirm).toHaveCount(0);
  await expect(toggle).not.toBeChecked();
  await owner.keyboard.press('Escape');
  expect((await schemaOf(projects)).map((p) => p.type)).toEqual(['title']);
  // This side keeps its links, one-way.
  expect((await schemaOf(db)).find((p) => p.name === 'Proje')!.config.partner).toBeNull();
  await openDb(projects);
  await expect(header(VIEWS_DB_TITLE)).toHaveCount(0);
});

test('change a text property into a two-way relation to Projeler', async () => {
  await openDb(db);
  await header('Metin').click();
  await menu().getByTestId('property-type').click();
  await owner.getByRole('listbox', { name: 'Tür' }).getByRole('option', { name: 'İlişki', exact: true }).click();
  const confirm = owner.getByRole('dialog', { name: 'Türü değiştir' });
  // Two databases may share the title in this run: the one seeded here is chosen by id.
  await confirm.getByRole('combobox', { name: 'İlişkili veritabanı' }).selectOption(projects);
  await confirm.getByRole('switch', { name: showOn(VIEWS_PROJECTS_TITLE) }).check();
  await confirm.getByRole('textbox', { name: `${VIEWS_PROJECTS_TITLE} üzerindeki adı` }).fill('Metin bağları');
  const saved = schemaSaved(db);
  await confirm.getByRole('button', { name: 'Türü değiştir' }).click();
  await saved;
  await expect(confirm).toHaveCount(0);
  await owner.keyboard.press('Escape');
  const metin = (await schemaOf(db)).find((p) => p.name === 'Metin')!;
  expect(metin).toMatchObject({ type: 'relation', config: { target: projects } });
  const side = (await schemaOf(projects)).find((p) => p.name === 'Metin bağları')!;
  expect(side).toMatchObject({ type: 'relation', config: { target: db, partner: metin.id } });
  expect(metin.config.partner).toBe(side.id);
});

test('the switch is disabled when the reader cannot change Projeler (görünümler): view only, or locked', async ({ browser }) => {
  const memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const member = await memberCtx.newPage();
  watch(member, 'member');
  await signInViaUi(member, MEMBER);
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'edit' });
  await apiIn(owner, 'PUT', `/api/pages/${projects}/share`, { principal: `u:${memberId}`, level: 'view' });
  /** Opens Proje's menu as `page` and waits until its related database was read (the switch is decided then). */
  const openSwitch = async (page: Page) => {
    await page.goto(`/p/${db}`);
    await expect(page.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
    const read = page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/databases/${projects}`);
    await page.getByRole('button', { name: 'Alanı düzenle: Proje', exact: true }).click();
    expect((await read).status()).toBe(200);
    return page.getByRole('dialog', { name: 'Alanı düzenle' }).getByTestId('relation-two-way');
  };
  // The member edits Görevler but only views Projeler: switching would change Projeler.
  await expect(await openSwitch(member)).toBeDisabled();
  await memberCtx.close();
  // The owner can, until Projeler is locked.
  await expect(await openSwitch(owner)).toBeEnabled();
  await owner.keyboard.press('Escape');
  await apiIn(owner, 'PATCH', `/api/pages/${projects}`, { locked: true });
  await expect(await openSwitch(owner)).toBeDisabled();
  await owner.keyboard.press('Escape');
  await apiIn(owner, 'PATCH', `/api/pages/${projects}`, { locked: false });
});

test('a self relation with a named other side makes a two-sided pair (P7-R78): 027 depends on 001, 001 waits for 027', async () => {
  const mech = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Mekanikler', properties: [] })).page.id;
  const [m001, m027] = (
    await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${mech}/rows`, { rows: [{ title: '001 · Kulüp Finansı' }, { title: '027 · Scout Ağı' }] })
  ).rows.map((r) => r.id);
  await openDb(mech);
  await owner.getByTestId('db-add-property').click();
  await owner.getByRole('listbox', { name: 'Alan ekle' }).getByRole('option', { name: 'İlişki', exact: true }).click();
  const rel = owner.getByRole('dialog', { name: 'İlişki' });
  await rel.getByRole('combobox', { name: 'İlişkili veritabanı' }).selectOption(mech);
  await rel.getByRole('switch', { name: showOn('Mekanikler') }).check();
  // Empty, the relation is its own other side; a name makes a second property here.
  const other = rel.getByRole('textbox', { name: 'Karşı alanın adı' });
  await expect(other).toHaveAttribute('placeholder', 'Boşsa bu alanın kendisi');
  await other.fill('Bunu Bekleyen');
  const saved = schemaSaved(mech);
  await rel.getByRole('button', { name: 'Alan ekle' }).click();
  await saved;
  await owner.keyboard.press('Escape');
  const props = await schemaOf(mech);
  const deps = props.find((p) => p.name === 'Mekanikler')!;
  const waiting = props.find((p) => p.name === 'Bunu Bekleyen')!;
  expect(deps.config).toMatchObject({ target: mech, partner: waiting.id });
  expect(waiting.config).toMatchObject({ target: mech, partner: deps.id });
  await expect(header('Bunu Bekleyen')).toBeVisible();

  await apiIn(owner, 'PATCH', `/api/pages/${m027}/properties`, { values: { [deps.id]: [m001] } });
  const cell = (row: string, prop: string) => owner.locator(`tr[data-row="${row}"] [data-property="${prop}"]`);
  await expect(cell(m001!, waiting.id).getByTestId('db-cell-value')).toContainText('027 · Scout Ağı');
  await expect(cell(m027!, deps.id).getByTestId('db-cell-value')).toContainText('001 · Kulüp Finansı');
  // 001 gains no dependency, 027 no waiter.
  await expect(cell(m001!, deps.id)).not.toContainText('·');
  await expect(cell(m027!, waiting.id)).not.toContainText('·');
});

test('an existing one-way self relation switched on with a name makes the pair, and its menu names the other side (F7)', async () => {
  const db2 = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Ekranlar', properties: [] })).page.id;
  await apiIn(owner, 'PATCH', `/api/databases/${db2}/schema`, { ops: [{ op: 'add', property: { name: 'Alt Ekranlar', type: 'relation', config: { target: db2 } } }] });
  await apiIn(owner, 'POST', `/api/databases/${db2}/rows`, { rows: [{ title: 'Transfer Merkezi' }] });
  await openDb(db2);
  await header('Alt Ekranlar').click();
  await menu().getByRole('textbox', { name: 'Karşı alanın adı' }).fill('Üst Ekran');
  const saved = schemaSaved(db2);
  await menu().getByRole('switch', { name: showOn('Ekranlar') }).check();
  await saved;
  const props = await schemaOf(db2);
  const alt = props.find((p) => p.name === 'Alt Ekranlar')!;
  const ust = props.find((p) => p.name === 'Üst Ekran')!;
  expect(alt.config).toMatchObject({ partner: ust.id });
  expect(ust.config).toMatchObject({ partner: alt.id });
  await expect(menu().getByTestId('relation-partner')).toHaveText('Üst Ekran');
  await owner.keyboard.press('Escape');
});
