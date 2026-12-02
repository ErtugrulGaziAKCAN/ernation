import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 6 Task 8: database templates. The owner makes "Toplantı" from the "Yeni ▾" menu (its page
// says it is a template; Durum, Sorumlu = Ben and a to-do body), sets it as the database's default,
// and the member's "Yeni" makes a row from it with the member as Sorumlu. "Boş sayfa", duplicate
// and delete, an empty row's template list and a board column's "+" (its Durum kept) follow.
// createWatch fails the run on any console error or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let db = '';
let memberId = '';
let ownerId = '';
let props: Record<string, string> = {};
let template = '';

const DURUM = [
  { id: 'bsl', name: 'Başlanmadı', color: 'default' },
  { id: 'sry', name: 'Sürüyor', color: 'blue' },
  { id: 'tmm', name: 'Tamamlandı', color: 'green' },
];

type Row = { id: string; title: string; values: Record<string, unknown> };
const rowsOf = async (filter?: unknown) => (await apiIn<{ rows: Row[] }>(owner, 'POST', `/api/databases/${db}/query`, filter ? { filter } : {})).rows;
const rowById = async (id: string) => (await apiIn<{ rows: Row[] }>(owner, 'POST', `/api/databases/${db}/query`, { ids: [id] })).rows[0]!;
const contentOf = async (id: string) => (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content`)).content;

async function openDb(page: Page, view?: string) {
  await page.goto(`/p/${db}${view ? `?v=${encodeURIComponent(view)}` : ''}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
}
/** The "Yeni ▾" menu's templates. */
const menuTemplates = (page: Page) => page.getByTestId('db-new-menu').getByTestId('db-template');
async function openNewMenu(page: Page) {
  await page.getByTestId('db-new-more').click();
  await expect(page.getByTestId('db-new-menu')).toBeVisible();
}
const fromTemplate = (page: Page) =>
  page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/rows/from-template` && r.ok());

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
  ownerId = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Şablon Ekibi', access: 'open' })).teamspace.id;
  const made = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'teamspace', id: ts },
    title: 'Toplantılar',
    properties: [
      { name: 'Durum', type: 'status', config: { options: DURUM, groups: [{ id: 'to_do', option_ids: ['bsl'] }, { id: 'in_progress', option_ids: ['sry'] }, { id: 'complete', option_ids: ['tmm'] }], default: 'bsl' } },
      { name: 'Sorumlu', type: 'people' },
    ],
  });
  db = made.page.id;
  props = Object.fromEntries(made.database.schema.properties.map((p) => [p.name, p.id]));
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  await apiIn(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'İlk toplantı' }] });
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('create "Toplantı" with Durum = Sürüyor, Sorumlu = Ben and a to-do body; set it as default; "Yeni" as the member opens a row with those values and the member as Sorumlu', async () => {
  test.setTimeout(90_000);
  await openDb(owner);
  await openNewMenu(owner);
  // No template yet: "Boş sayfa" and "Yeni şablon".
  await expect(menuTemplates(owner)).toHaveCount(0);
  await owner.getByRole('menuitem', { name: 'Yeni şablon' }).click();
  await expect(owner.getByTestId('template-banner')).toContainText('Şablonu düzenliyorsunuz: Toplantılar', { timeout: 15_000 });
  template = /\/p\/([0-9a-f-]{36})/.exec(owner.url())![1]!;
  // The share menu follows the database.
  await expect(owner.getByTestId('share-button')).toBeDisabled();
  await expect(owner.getByTestId('share-button')).toHaveAttribute('title', 'Şablonlar veritabanının paylaşımını izler.');

  const titled = owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/pages/${template}` && r.ok());
  await owner.getByTestId('page-title').click();
  await owner.keyboard.insertText('Toplantı');
  await owner.keyboard.press('Enter');
  await titled;

  const cell = (name: string) => owner.getByTestId('row-properties').locator(`[data-property="${props[name]}"] [data-testid="db-cell-value"]`);
  // Each value's write lands before the next one starts (a write sent meanwhile would carry the older
  // property time and be merged after a 409, as on any row).
  const propsWrite = () => owner.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/pages/${template}/properties` && r.ok());
  await cell('Durum').click();
  const durum = propsWrite();
  await owner.getByRole('listbox', { name: 'Durum' }).getByRole('option', { name: 'Sürüyor' }).click();
  await durum;
  await expect(cell('Durum')).toContainText('Sürüyor');
  await owner.keyboard.press('Escape');
  await cell('Sorumlu').click();
  const wrote = propsWrite();
  await owner.getByRole('listbox', { name: 'Sorumlu' }).getByRole('option', { name: 'Ben' }).click();
  await wrote;
  await owner.keyboard.press('Escape');
  await expect(cell('Sorumlu')).toContainText('Ben');

  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await owner.getByTestId('editor-body').locator('.bn-inline-content').last().click();
  await owner.keyboard.type('[] Gündem');
  await expect(owner.getByTestId('editor-body').locator('[data-content-type="checkListItem"]')).toContainText('Gündem');

  // Back to the database; the template is the default for every view.
  await owner.getByTestId('template-back').click();
  await expect(owner.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await openNewMenu(owner);
  await expect(menuTemplates(owner)).toHaveCount(1);
  await expect(menuTemplates(owner).first()).toContainText('Toplantı');
  await menuTemplates(owner).first().getByTestId('db-template-options').click();
  await owner.getByTestId('db-template-menu').getByRole('menuitem', { name: 'Varsayılan yap' }).click();
  const set = owner.waitForResponse((r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === `/api/databases/${db}/default-template` && r.ok());
  await owner.getByTestId('db-template-defaults').getByRole('menuitem', { name: 'Tüm görünümler için' }).click();
  await set;
  await expect(menuTemplates(owner).first()).toContainText('Varsayılan');
  await owner.keyboard.press('Escape');

  // The member's "Yeni": a row from the default, its "Ben" the member.
  await openDb(member);
  const created = fromTemplate(member);
  await member.getByTestId('db-new-row').click();
  const id = ((await (await created).json()) as { rows: { id: string }[] }).rows[0]!.id;
  const row = await rowById(id);
  expect(row.title).toBe('Toplantı');
  expect(row.values[props['Durum']!]).toBe('sry');
  expect(row.values[props['Sorumlu']!]).toEqual([memberId]);
  await expect.poll(() => contentOf(id), { timeout: 10_000 }).toContain('[ ] Gündem');
  // The template itself is no row of the view.
  expect((await rowsOf()).map((r) => r.id)).not.toContain(template);
});

test('"Yeni ▾ › Boş sayfa" creates an empty row', async () => {
  await openDb(member);
  const before = (await rowsOf()).length;
  await openNewMenu(member);
  // The member (edit_content) uses templates but has no "Yeni şablon" or "⋯".
  await expect(member.getByRole('menuitem', { name: 'Yeni şablon' })).toHaveCount(0);
  await expect(member.getByTestId('db-template-options')).toHaveCount(0);
  const created = fromTemplate(member);
  await member.getByRole('menuitem', { name: 'Boş sayfa' }).click();
  const id = ((await (await created).json()) as { rows: { id: string }[] }).rows[0]!.id;
  const row = await rowById(id);
  expect(row.title).toBe('');
  expect(row.values[props['Sorumlu']!]).toBeUndefined();
  expect((await rowsOf()).length).toBe(before + 1);
});

test('duplicate and delete a template', async () => {
  await openDb(owner);
  await openNewMenu(owner);
  await menuTemplates(owner).first().getByTestId('db-template-options').click();
  const copied = owner.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/databases/${db}/templates` && r.status() === 201);
  await owner.getByTestId('db-template-menu').getByRole('menuitem', { name: 'Çoğalt' }).click();
  await copied;
  await expect(menuTemplates(owner)).toHaveCount(2);
  await expect(menuTemplates(owner).nth(1)).toContainText('Toplantı');
  await menuTemplates(owner).nth(1).getByTestId('db-template-options').click();
  await owner.getByTestId('db-template-menu').getByRole('menuitem', { name: 'Sil' }).click();
  await expect(owner.getByRole('dialog')).toContainText('Bu şablon silinsin mi?');
  await owner.getByRole('dialog').getByRole('button', { name: 'Sil' }).click();
  await expect(menuTemplates(owner)).toHaveCount(1);
  const listed = await apiIn<{ templates: { id: string }[]; default_template: string | null }>(owner, 'GET', `/api/databases/${db}/templates`);
  expect(listed).toEqual({ templates: [expect.objectContaining({ id: template })], default_template: template });
  await owner.keyboard.press('Escape');
});

test('an empty row offers templates; picking one fills it', async () => {
  const [made] = (await apiIn<{ rows: { id: string }[] }>(member, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: '' }] })).rows;
  await member.goto(`/p/${made!.id}`);
  await expect(member.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  const offer = member.getByTestId('empty-row-templates');
  await expect(offer).toContainText('Bir şablonla başlayın');
  const applied = member.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/pages/${made!.id}/apply-template` && r.ok());
  await offer.getByTestId('empty-row-template').filter({ hasText: 'Toplantı' }).click();
  await applied;
  await expect(member.getByTestId('editor-body')).toContainText('Gündem', { timeout: 10_000 });
  await expect(offer).toHaveCount(0);
  await expect(member.getByTestId('page-title')).toHaveText('Toplantı');
  const row = await rowById(made!.id);
  // Durum had its default (Başlanmadı) and keeps it; Sorumlu was empty and takes the member.
  expect(row.values[props['Durum']!]).toBe('bsl');
  expect(row.values[props['Sorumlu']!]).toEqual([memberId]);
});

test('a board column "+" uses the default and keeps the column\'s Durum', async () => {
  const view = (await apiIn<{ views: { id: string }[] }>(owner, 'PATCH', `/api/databases/${db}/views`, { ops: [{ op: 'add', view: { type: 'board', name: 'Pano', group_by: { property: props['Durum'] } } }] })).views.at(-1)!.id;
  await openDb(owner, view);
  const head = owner.locator('[data-testid="board-column-head"][data-group="tmm"]');
  await expect(head).toBeVisible({ timeout: 15_000 });
  const created = fromTemplate(owner);
  await head.getByTestId('board-column-add').click();
  const res = await created;
  expect((res.request().postDataJSON() as { view?: string }).view).toBe(view);
  const id = ((await res.json()) as { rows: { id: string }[] }).rows[0]!.id;
  const row = await rowById(id);
  expect(row.title).toBe('Toplantı');
  expect(row.values[props['Durum']!]).toBe('tmm');
  expect(row.values[props['Sorumlu']!]).toEqual([ownerId]);
  await expect(owner.locator('[data-testid="board-column"][data-group="tmm"]').locator(`[data-testid="board-card"][data-row="${id}"]`)).toBeVisible();
});
