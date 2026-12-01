import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { apiIn, createWatch, OWNER, signInViaUi } from './helpers';

// Plan 4 Task 11: the property menu, the type settings, the formula editor and a database's
// version history, as the owner. Every property type added from "+", a rename a formula follows,
// a type change and a delete that ask first, options (add, colour, drag to reorder: the order
// sorts), the formula editor's live errors and its save (createWatch fails the run on any
// Content-Security-Policy violation while it compiles: P4-R36), a two-way relation with a sum
// rollup that follows the related row, number formats and bars, and a restore that brings back a
// row deleted after the version.

// The formula editor's cycle check is the server's: that test adds the one 400 it provokes, pinned
// to its database, and checks it happened exactly once (M6).
const expected: RegExp[] = [/^owner 401 GET \/auth\/me$/];
const { watch, errors, badResponses, unexpected } = createWatch(expected);

test.describe.configure({ mode: 'serial' });

type Prop = { id: string; name: string; type: string; config: Record<string, unknown> };
type Db = { page: { id: string; title: string }; database: { schema: { properties: Prop[] } } };

let ctx: BrowserContext;
let owner: Page;
let ts = '';

const schemaOf = async (id: string) => (await apiIn<{ database: { schema: { properties: Prop[] } } }>(owner, 'GET', `/api/databases/${id}`)).database.schema.properties;
const propId = (db: Db, name: string) => db.database.schema.properties.find((p) => p.name === name)!.id;
const cell = (rowId: string, propId: string): Locator => owner.locator(`tr[data-row="${rowId}"] [data-property="${propId}"]`).getByTestId('db-cell-value');
const header = (name: string) => owner.getByRole('button', { name: `Alanı düzenle: ${name}`, exact: true });
const menu = () => owner.getByRole('dialog', { name: 'Alanı düzenle' });
const schemaSaved = (id: string) => owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${id}/schema` && r.ok());

async function newDatabase(title: string, properties: object[]): Promise<Db> {
  return apiIn<Db>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title, properties });
}
async function addRows(db: string, rows: object[]): Promise<string[]> {
  return (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/rows`, { rows })).rows.map((r) => r.id);
}
async function openDb(id: string) {
  await owner.goto(`/p/${id}`);
  await expect(owner.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(owner.getByTestId('db-table')).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Alan Ekibi', access: 'open' })).teamspace.id;
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('add one property of every type from "+"', async () => {
  test.setTimeout(120_000);
  const db = await newDatabase('Her Tür', []);
  await openDb(db.page.id);
  const id = db.page.id;
  const th = owner.getByTestId('db-table').locator('thead th[data-property]');
  await expect(th).toHaveCount(1);
  const simple = [
    'Metin', 'Sayı', 'Seçim', 'Çoklu seçim', 'Durum', 'Tarih', 'Kişi', 'Dosyalar ve medya', 'Onay kutusu', 'URL', 'E-posta', 'Telefon', 'Formül',
  ];
  const after = ['Oluşturulma zamanı', 'Son düzenlenme zamanı', 'Oluşturan', 'Son düzenleyen', 'Kimlik', 'Konum'];
  const add = async (type: string) => {
    await owner.getByTestId('db-add-property').click();
    const types = owner.getByRole('listbox', { name: 'Alan ekle' });
    await expect(types.getByRole('option')).toHaveCount(21);
    const done = schemaSaved(id);
    await types.getByRole('option', { name: type, exact: true }).click();
    await done;
  };
  // The search field narrows the list by name (M8); Enter takes the one left.
  await owner.getByTestId('db-add-property').click();
  await owner.getByTestId('type-search').fill('kon');
  await expect(owner.getByRole('listbox', { name: 'Alan ekle' }).getByRole('option')).toHaveText(['Konum']);
  await owner.keyboard.press('Escape');
  let n = 1;
  for (const type of [...simple, ...after]) {
    await add(type);
    await expect(th).toHaveCount(++n);
    // The new property's menu opens on its header, its name selected to type over.
    await expect(menu()).toBeVisible();
    await expect(menu().getByTestId('property-name')).toHaveValue(type);
    if (type === 'Formül') {
      await expect(owner.getByTestId('formula-editor')).toBeVisible();
      await owner.keyboard.press('Escape');
      await expect(owner.getByTestId('formula-editor')).toHaveCount(0);
    }
    await owner.keyboard.press('Escape');
    await expect(menu()).toHaveCount(0);
  }

  // A relation asks for its database first; this one points at itself.
  await owner.getByTestId('db-add-property').click();
  await owner.getByRole('listbox', { name: 'Alan ekle' }).getByRole('option', { name: 'İlişki', exact: true }).click();
  const rel = owner.getByRole('dialog', { name: 'İlişki' });
  await rel.getByRole('combobox', { name: 'İlişkili veritabanı' }).selectOption({ label: 'Her Tür (bu veritabanı)' });
  // A self relation can be two-way: one property that works both ways (M1).
  await rel.getByRole('switch', { name: 'Her Tür üzerinde göster' }).check();
  let done = schemaSaved(id);
  await rel.getByRole('button', { name: 'Alan ekle' }).click();
  await done;
  await expect(th).toHaveCount(++n);
  await owner.keyboard.press('Escape');

  // A rollup over that relation.
  await owner.getByTestId('db-add-property').click();
  await owner.getByRole('listbox', { name: 'Alan ekle' }).getByRole('option', { name: 'Roll-up', exact: true }).click();
  const roll = owner.getByRole('dialog', { name: 'Roll-up' });
  await roll.getByRole('combobox', { name: 'İlişki', exact: true }).selectOption({ label: 'Her Tür' });
  await roll.getByRole('combobox', { name: 'Alan', exact: true }).selectOption({ label: 'Ad' });
  await roll.getByRole('combobox', { name: 'Hesapla' }).selectOption({ label: 'Tümünü say' });
  done = schemaSaved(id);
  await roll.getByRole('button', { name: 'Alan ekle' }).click();
  await done;
  await expect(th).toHaveCount(++n);
  await owner.keyboard.press('Escape');

  const self = (await schemaOf(id)).find((p) => p.type === 'relation')!;
  expect(self.config).toMatchObject({ target: id, partner: self.id });
  const types = (await schemaOf(id)).map((p) => p.type).sort();
  expect(types).toEqual(
    [
      'title', 'rich_text', 'number', 'select', 'multi_select', 'status', 'date', 'people', 'files', 'checkbox', 'url', 'email', 'phone',
      'formula', 'relation', 'rollup', 'created_time', 'last_edited_time', 'created_by', 'last_edited_by', 'unique_id', 'place',
    ].sort(),
  );
  // The status starts with its three default options, one per group; "Kimlik" can be added once.
  const status = (await schemaOf(id)).find((p) => p.type === 'status')!;
  expect((status.config.options as { name: string }[]).map((o) => o.name)).toEqual(['Başlanmadı', 'Sürüyor', 'Tamamlandı']);
  await owner.getByTestId('db-add-property').click();
  await expect(owner.getByRole('listbox', { name: 'Alan ekle' }).getByRole('option', { name: 'Kimlik', exact: true })).toBeDisabled();
  await owner.keyboard.press('Escape');
});

test('rename a property and a formula naming it keeps working', async () => {
  const db = await newDatabase('Yeniden Adlandırma', [{ name: 'Adet', type: 'number' }]);
  await apiIn(owner, 'PATCH', `/api/databases/${db.page.id}/schema`, { ops: [{ op: 'add', property: { name: 'İki kat', type: 'formula', config: { expression: 'prop("Adet") * 2' } } }] });
  const [row] = await addRows(db.page.id, [{ title: 'Satır', values: { [propId(db, 'Adet')]: 3 } }]);
  await openDb(db.page.id);
  const formula = (await schemaOf(db.page.id)).find((p) => p.name === 'İki kat')!.id;
  await expect(cell(row!, formula)).toHaveText('6');

  await header('Adet').click();
  const done = schemaSaved(db.page.id);
  await menu().getByTestId('property-name').fill('Miktar');
  await owner.keyboard.press('Enter');
  await done;
  await owner.keyboard.press('Escape');
  await expect(header('Miktar')).toBeVisible();
  await expect(header('Adet')).toHaveCount(0);
  const props = await schemaOf(db.page.id);
  expect(props.find((p) => p.id === formula)!.config.expression).toBe('prop("Miktar") * 2');
  await expect(cell(row!, formula)).toHaveText('6');
});

test('change Metin to Seçim after confirming: values become tags', async () => {
  const db = await newDatabase('Tür Değişimi', [{ name: 'Renk', type: 'rich_text' }]);
  const text = (s: string) => [{ type: 'text', text: s, styles: {} }];
  const rows = await addRows(db.page.id, [
    { title: 'Bir', values: { [propId(db, 'Renk')]: text('Kırmızı') } },
    { title: 'İki', values: { [propId(db, 'Renk')]: text('Mavi') } },
  ]);
  await openDb(db.page.id);
  await header('Renk').click();
  await menu().getByTestId('property-type').click();
  await owner.getByRole('listbox', { name: 'Tür' }).getByRole('option', { name: 'Seçim', exact: true }).click();
  const confirm = owner.getByRole('dialog', { name: 'Türü değiştir' });
  await expect(confirm.getByTestId('property-confirm')).toContainText('“Renk” alanının türü Seçim olsun mu? Değerler dönüştürülür; dönüşmeyenler boşalır.');
  const done = schemaSaved(db.page.id);
  await confirm.getByRole('button', { name: 'Türü değiştir' }).click();
  await done;
  await expect(confirm).toHaveCount(0);
  await owner.keyboard.press('Escape');
  const id = propId(db, 'Renk');
  await expect(cell(rows[0]!, id).locator('.db-tag')).toHaveText('Kırmızı');
  await expect(cell(rows[1]!, id).locator('.db-tag')).toHaveText('Mavi');
  const prop = (await schemaOf(db.page.id)).find((p) => p.id === id)!;
  expect(prop.type).toBe('select');
  expect((prop.config.options as { name: string }[]).map((o) => o.name).sort()).toEqual(['Kırmızı', 'Mavi']);
});

test('delete a property after confirming', async () => {
  const db = await newDatabase('Silme', [{ name: 'Gereksiz', type: 'number' }, { name: 'Kalır', type: 'checkbox' }]);
  await openDb(db.page.id);
  await header('Gereksiz').click();
  // The menu keeps Tab inside it: past "Alanı sil" comes the name again, and back (I3); Escape
  // closes it and focus returns to the header.
  const del = menu().getByRole('button', { name: 'Alanı sil' });
  await del.focus();
  await owner.keyboard.press('Tab');
  await expect(menu().getByTestId('property-name')).toBeFocused();
  await owner.keyboard.press('Shift+Tab');
  await expect(del).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(menu()).toHaveCount(0);
  await expect(header('Gereksiz')).toBeFocused();
  await header('Gereksiz').click();
  await menu().getByRole('button', { name: 'Alanı sil' }).click();
  const confirm = owner.getByRole('dialog', { name: 'Alanı sil' });
  await expect(confirm).toContainText('“Gereksiz” alanı silinsin mi? Bütün değerleri silinir; sürüm geçmişinden geri yüklenebilir.');
  // "Vazgeç" keeps it.
  await confirm.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(header('Gereksiz')).toBeVisible();
  await menu().getByRole('button', { name: 'Alanı sil' }).click();
  const done = schemaSaved(db.page.id);
  await owner.getByRole('dialog', { name: 'Alanı sil' }).getByRole('button', { name: 'Sil', exact: true }).click();
  await done;
  await expect(header('Gereksiz')).toHaveCount(0);
  await expect(menu()).toHaveCount(0);
  await expect(header('Kalır')).toBeVisible();
  expect((await schemaOf(db.page.id)).map((p) => p.name)).toEqual(['Ad', 'Kalır']);
});

test('options: add, colour, drag to reorder; the table sorts tags in the new order', async () => {
  const db = await newDatabase('Seçenekler', [{ name: 'Öncelik', type: 'select', config: { options: [{ name: 'Düşük', color: 'gray' }, { name: 'Orta', color: 'yellow' }] } }]);
  const options = async () => ((await schemaOf(db.page.id)).find((p) => p.name === 'Öncelik')!.config.options as { id: string; name: string; color: string }[]);
  const opt = async (name: string) => (await options()).find((o) => o.name === name)!.id;
  const prop = propId(db, 'Öncelik');
  const [low, mid] = await addRows(db.page.id, [
    { title: 'Düşük iş', values: { [prop]: await opt('Düşük') } },
    { title: 'Orta iş', values: { [prop]: await opt('Orta') } },
  ]);
  await openDb(db.page.id);
  await header('Öncelik').click();
  const editor = menu().getByTestId('options-editor');

  // Add.
  await editor.getByRole('button', { name: 'Seçenek ekle' }).click();
  let done = schemaSaved(db.page.id);
  await editor.getByRole('textbox', { name: 'Seçenek adı' }).fill('Yüksek');
  await owner.keyboard.press('Enter');
  await done;
  await expect(editor.locator('.db-opt-row')).toHaveText(['Düşük', 'Orta', 'Yüksek']);

  // Colour.
  await editor.getByRole('button', { name: 'Seçeneği düzenle: Yüksek' }).click();
  const optionMenu = owner.getByRole('dialog', { name: 'Seçeneği düzenle: Yüksek' });
  done = schemaSaved(db.page.id);
  await optionMenu.getByRole('radio', { name: 'Kırmızı' }).click();
  await done;
  await expect(optionMenu.getByRole('radio', { name: 'Kırmızı' })).toHaveAttribute('aria-checked', 'true');
  await owner.keyboard.press('Escape');
  expect((await options()).find((o) => o.name === 'Yüksek')!.color).toBe('red');

  // Drag "Yüksek" onto the top half of "Düşük": it goes first. The option menu closes first
  // (it can still cover the rows while it animates out), and the drag moves in steps so the
  // drop target sees every pointer event on a slow runner.
  await expect(optionMenu).toBeHidden();
  const from = await editor.locator('.db-opt-row[data-option="Yüksek"]').boundingBox();
  const to = await editor.locator('.db-opt-row[data-option="Düşük"]').boundingBox();
  done = schemaSaved(db.page.id);
  await owner.mouse.move(from!.x + 40, from!.y + from!.height / 2);
  await owner.mouse.down();
  await owner.mouse.move(to!.x + 40, to!.y + 3, { steps: 12 });
  await owner.mouse.up();
  await done;
  await expect(editor.locator('.db-opt-row')).toHaveText(['Yüksek', 'Düşük', 'Orta']);
  expect((await options()).map((o) => o.name)).toEqual(['Yüksek', 'Düşük', 'Orta']);
  await owner.keyboard.press('Escape');

  // The option order is the sort order: ascending puts Yüksek first.
  const [high] = await addRows(db.page.id, [{ title: 'Yüksek iş', values: { [prop]: await opt('Yüksek') } }]);
  await expect(cell(high!, prop).locator('.db-tag')).toHaveClass(/tag-red/);
  const sorted = await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db.page.id}/query`, { sorts: [{ property: prop, direction: 'ascending' }] });
  expect(sorted.rows.map((r) => r.id)).toEqual([high, low, mid]);

  // Deleting an option asks first and says how many rows lose it (I2); "Vazgeç" keeps it.
  await header('Öncelik').click();
  await editor.getByRole('button', { name: 'Seçeneği düzenle: Orta' }).click();
  await owner.getByRole('dialog', { name: 'Seçeneği düzenle: Orta' }).getByRole('button', { name: 'Sil', exact: true }).click();
  const ask = owner.getByRole('dialog', { name: 'Seçeneği sil' });
  await expect(ask).toContainText('“Orta” seçeneği silinsin mi? 1 satır bu değeri kaybeder; sürüm geçmişinden geri yüklenebilir.');
  await ask.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(cell(mid!, prop).locator('.db-tag')).toHaveText('Orta');
  await editor.getByRole('button', { name: 'Seçeneği düzenle: Orta' }).click();
  await owner.getByRole('dialog', { name: 'Seçeneği düzenle: Orta' }).getByRole('button', { name: 'Sil', exact: true }).click();
  done = schemaSaved(db.page.id);
  await owner.getByRole('dialog', { name: 'Seçeneği sil' }).getByRole('button', { name: 'Sil', exact: true }).click();
  await done;
  await expect(editor.locator('.db-opt-row')).toHaveText(['Yüksek', 'Düşük']);
  await expect(cell(mid!, prop).locator('.db-tag')).toHaveCount(0);
  await expect(cell(low!, prop).locator('.db-tag')).toHaveText('Düşük');
});

test('the formula editor shows "Alan bulunamadı: Yok", then saves prop("Adet") * 2 and the cells show the results', async () => {
  const db = await newDatabase('Formüller', [{ name: 'Adet', type: 'number' }]);
  await apiIn(owner, 'PATCH', `/api/databases/${db.page.id}/schema`, { ops: [{ op: 'add', property: { name: 'Sonuç', type: 'formula', config: { expression: '' } } }] });
  const rows = await addRows(db.page.id, [
    { title: 'İki', values: { [propId(db, 'Adet')]: 2 } },
    { title: 'Beş', values: { [propId(db, 'Adet')]: 5 } },
  ]);
  const formula = (await schemaOf(db.page.id)).find((p) => p.name === 'Sonuç')!.id;
  await openDb(db.page.id);
  await header('Sonuç').click();
  await menu().getByTestId('formula-open').click();
  const editor = owner.getByTestId('formula-editor');
  const input = editor.getByTestId('formula-input');
  await expect(input).toBeFocused();

  await owner.keyboard.type('prop("Yok")');
  await expect(editor.getByTestId('formula-status')).toHaveText('Alan bulunamadı: Yok');
  await expect(editor.locator('.db-fx-bad')).toHaveText('prop("Yok")');
  await expect(editor.getByRole('button', { name: 'Bitti' })).toBeDisabled();
  // Enter does not save a formula with an error.
  await owner.keyboard.press('Enter');
  await expect(editor).toBeVisible();

  // A formula that reads itself is refused by the server (formula_cycle) and the reason shows under the box.
  const cycle = `owner 400 PATCH /api/databases/${db.page.id}/schema`;
  expected.push(new RegExp(`^${cycle}$`));
  await input.fill('prop("Sonuç") + 1');
  await expect(editor.getByTestId('formula-status')).not.toHaveText(/Alan bulunamadı/);
  const refused = owner.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/databases/${db.page.id}/schema`) && r.status() === 400);
  await input.press('Enter');
  await refused;
  await expect(editor.getByTestId('formula-status')).toHaveText('Formül kendine dayanıyor');
  await expect(editor).toBeVisible();
  expect(badResponses.filter((l) => l === cycle)).toHaveLength(1);

  // "Alanlar" inserts at the caret; the name shows as a chip.
  await input.fill('');
  await editor.getByRole('button', { name: 'Adet', exact: true }).click();
  await expect(input).toHaveValue('prop("Adet")');
  await expect(editor.locator('.db-fx-chip')).toHaveText('prop("Adet")');
  await input.press('End');
  await owner.keyboard.type(' * 2');
  await expect(editor.getByTestId('formula-status')).toHaveText('Sonuç: sayı');
  // Shift+Enter is a new line, Tab two spaces; a comment is fine.
  await owner.keyboard.press('Shift+Enter');
  await owner.keyboard.press('Tab');
  await owner.keyboard.type('/* iki kat */');
  await expect(input).toHaveValue('prop("Adet") * 2\n  /* iki kat */');
  await expect(editor.locator('.db-fx-comment')).toHaveText('/* iki kat */');

  const done = schemaSaved(db.page.id);
  await owner.keyboard.press('Enter');
  await done;
  await expect(editor).toHaveCount(0);
  await expect(cell(rows[0]!, formula)).toHaveText('4');
  await expect(cell(rows[1]!, formula)).toHaveText('10');
  expect((await schemaOf(db.page.id)).find((p) => p.id === formula)!.config.expression).toBe('prop("Adet") * 2\n  /* iki kat */');
});

test('a two-way relation to Projeler and a sum rollup: changing a project\'s number updates the rollup', async () => {
  const projects = await newDatabase('Proje Bütçeleri', [{ name: 'Bütçe', type: 'number' }]);
  const budget = propId(projects, 'Bütçe');
  const [a, b] = await addRows(projects.page.id, [
    { title: 'Site', values: { [budget]: 100 } },
    { title: 'Uygulama', values: { [budget]: 50 } },
  ]);
  const tasks = await newDatabase('İş Listesi', []);
  const [task] = await addRows(tasks.page.id, [{ title: 'Ortak iş' }]);
  await openDb(tasks.page.id);

  await owner.getByTestId('db-add-property').click();
  await owner.getByRole('listbox', { name: 'Alan ekle' }).getByRole('option', { name: 'İlişki', exact: true }).click();
  const rel = owner.getByRole('dialog', { name: 'İlişki' });
  await rel.getByRole('combobox', { name: 'İlişkili veritabanı' }).selectOption({ label: 'Proje Bütçeleri' });
  await rel.getByRole('switch', { name: 'Proje Bütçeleri üzerinde göster' }).check();
  let done = schemaSaved(tasks.page.id);
  await rel.getByRole('button', { name: 'Alan ekle' }).click();
  await done;
  await owner.keyboard.press('Escape');
  const relation = (await schemaOf(tasks.page.id)).find((p) => p.type === 'relation')!;
  expect(relation.name).toBe('Proje Bütçeleri');
  // The other side is on Proje Bütçeleri, named after this database.
  expect((await schemaOf(projects.page.id)).find((p) => p.type === 'relation')).toMatchObject({ name: 'İş Listesi', config: { partner: relation.id } });
  await apiIn(owner, 'PATCH', `/api/pages/${task}/properties`, { values: { [relation.id]: [a, b] } });
  // The table has heard of that write before the next schema edit (its version is then the one to build on).
  await expect(cell(task!, relation.id)).toContainText('Site');

  // A second two-way relation to the same database: the other side's name is taken, so the server
  // numbers it (I1); a name typed for the other side is used as it is.
  for (const typed of ['', 'Bağlı işler']) {
    await owner.getByTestId('db-add-property').click();
    await owner.getByRole('listbox', { name: 'Alan ekle' }).getByRole('option', { name: 'İlişki', exact: true }).click();
    const again = owner.getByRole('dialog', { name: 'İlişki' });
    await again.getByRole('combobox', { name: 'İlişkili veritabanı' }).selectOption({ label: 'Proje Bütçeleri' });
    await again.getByRole('switch', { name: 'Proje Bütçeleri üzerinde göster' }).check();
    if (typed) await again.getByRole('textbox', { name: 'Proje Bütçeleri üzerindeki adı' }).fill(typed);
    done = schemaSaved(tasks.page.id);
    await again.getByRole('button', { name: 'Alan ekle' }).click();
    await done;
    await owner.keyboard.press('Escape');
  }
  expect((await schemaOf(projects.page.id)).filter((p) => p.type === 'relation').map((p) => p.name)).toEqual(['İş Listesi', 'İş Listesi 2', 'Bağlı işler']);
  // An existing two-way relation's settings rename its other side, in the other database.
  await header('Proje Bütçeleri').click();
  const side = menu().getByRole('textbox', { name: 'Proje Bütçeleri üzerindeki adı' });
  await expect(side).toHaveValue('İş Listesi');
  const renamed = owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${projects.page.id}/schema` && r.ok());
  await side.fill('Görevler (iş listesi)');
  await side.press('Enter');
  await renamed;
  await owner.keyboard.press('Escape');
  expect((await schemaOf(projects.page.id)).find((p) => p.config.partner === relation.id)!.name).toBe('Görevler (iş listesi)');

  await owner.getByTestId('db-add-property').click();
  await owner.getByRole('listbox', { name: 'Alan ekle' }).getByRole('option', { name: 'Roll-up', exact: true }).click();
  const roll = owner.getByRole('dialog', { name: 'Roll-up' });
  await roll.getByRole('combobox', { name: 'İlişki', exact: true }).selectOption({ label: 'Proje Bütçeleri' });
  await roll.getByRole('combobox', { name: 'Alan', exact: true }).selectOption({ label: 'Bütçe' });
  // A number target offers the number functions, a checkbox's are not there.
  await expect(roll.getByRole('combobox', { name: 'Hesapla' }).locator('option', { hasText: 'Toplam' })).toHaveCount(1);
  await expect(roll.getByRole('combobox', { name: 'Hesapla' }).locator('option', { hasText: 'İşaretli yüzdesi' })).toHaveCount(0);
  await roll.getByRole('combobox', { name: 'Hesapla' }).selectOption({ label: 'Toplam' });
  done = schemaSaved(tasks.page.id);
  await roll.getByRole('button', { name: 'Alan ekle' }).click();
  await done;
  await owner.keyboard.press('Escape');
  const rollup = (await schemaOf(tasks.page.id)).find((p) => p.type === 'rollup')!;
  await expect(cell(task!, rollup.id)).toHaveText('150');

  // A project's budget changes elsewhere: the open table follows.
  await apiIn(owner, 'PATCH', `/api/pages/${a}/properties`, { values: { [budget]: 300 } });
  await expect(cell(task!, rollup.id)).toHaveText('350', { timeout: 10_000 });
});

test('number as lira and as a bar', async () => {
  const db = await newDatabase('Sayılar', [{ name: 'Tutar', type: 'number' }]);
  const [row] = await addRows(db.page.id, [{ title: 'Ödeme', values: { [propId(db, 'Tutar')]: 1234.5 } }]);
  const id = propId(db, 'Tutar');
  await openDb(db.page.id);
  await header('Tutar').click();
  const settings = menu().getByTestId('number-settings');
  let done = schemaSaved(db.page.id);
  await settings.getByRole('combobox', { name: 'Sayı biçimi' }).selectOption('lira');
  await done;
  await expect(cell(row!, id)).toContainText('₺');
  await expect(cell(row!, id)).toContainText('1.234,5');

  done = schemaSaved(db.page.id);
  await settings.getByRole('combobox', { name: 'Göster' }).selectOption({ label: 'Çubuk' });
  await done;
  // A bar shows its colour and divisor; 1234.5 of 100 fills it.
  await expect(settings.getByRole('radiogroup', { name: 'Renk' })).toBeVisible();
  await expect(settings.getByRole('textbox', { name: 'Bölen' })).toHaveValue('100');
  done = schemaSaved(db.page.id);
  await settings.getByRole('radio', { name: 'Mavi' }).click();
  await done;
  await owner.keyboard.press('Escape');
  await expect(cell(row!, id).locator('.db-bar')).toBeVisible();
  const prop = (await schemaOf(db.page.id)).find((p) => p.id === id)!;
  expect(prop.config).toMatchObject({ format: 'lira', show_as: 'bar', color: 'blue' });
});

test('restore a database version: a deleted row comes back', async () => {
  test.setTimeout(90_000);
  const db = await newDatabase('Sürümlü Tablo', [{ name: 'Puan', type: 'number' }]);
  const [keep, gone] = await addRows(db.page.id, [
    { title: 'Kalacak satır', values: { [propId(db, 'Puan')]: 1 } },
    { title: 'Silinecek satır', values: { [propId(db, 'Puan')]: 2 } },
  ]);
  const versions = () => apiIn<{ versions: { id: string }[] }>(owner, 'GET', `/api/pages/${db.page.id}/history`).then((r) => r.versions.length);
  // The Workspace DO saves a version 3 s after the last change on the e2e timings.
  await expect.poll(versions, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  await apiIn(owner, 'DELETE', `/api/pages/${gone}`);
  await openDb(db.page.id);
  await expect(owner.getByTestId('db-table').locator('tbody tr')).toHaveCount(1);

  await owner.getByTestId('history-button').click();
  const panel = owner.getByTestId('history-panel');
  await expect(panel.getByRole('heading', { name: 'Sürüm geçmişi' })).toBeVisible();
  await panel.locator('.history-row').last().click();
  const preview = owner.getByTestId('db-version-preview');
  await expect(preview).toContainText('2 satır');
  await expect(preview.locator('.db-preview-row')).toHaveText(['Kalacak satır', 'Silinecek satır']);
  await panel.getByRole('button', { name: 'Geri yükle' }).click();
  const confirm = owner.getByRole('dialog', { name: 'Sürümü geri yükle' });
  await expect(confirm).toContainText('Bu sürüm geri yüklensin mi? Satırlar ve alanlar bu sürümdeki hâline döner; satırların içerikleri değişmez.');
  const restored = owner.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes(`/api/pages/${db.page.id}/history/`) && r.ok());
  await confirm.getByRole('button', { name: 'Geri yükle' }).click();
  await restored;
  await expect(panel).toHaveCount(0);
  await expect(owner.getByTestId('db-table')).toBeVisible();
  await expect(owner.getByTestId('db-table').locator('tbody tr')).toHaveCount(2);
  await expect(owner.locator(`tr[data-row="${gone}"]`)).toBeVisible();
  await expect(owner.locator(`tr[data-row="${keep}"]`)).toBeVisible();
});
