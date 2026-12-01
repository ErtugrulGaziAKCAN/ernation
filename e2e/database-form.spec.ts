import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { seedViewsDb } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 5 Task 8: the form view. The owner adds a Form view to the fixture database, names it
// "Talep formu", makes Durum required and shows "Neden?" only when Durum is Engelli; a member who
// may only view the database fills it (the required error, the condition, the confirmation) and
// sees the new row in the table, and never the builder. createWatch fails the run on any console
// error, Content-Security-Policy violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let db = '';
let formView = '';
let props: Record<string, string> = {};

const viewsSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views` && r.ok());
const card = (page: Page, name: string) => page.getByTestId('form-builder-question').filter({ has: page.locator('.form-card-prop', { hasText: new RegExp(`^${name.replace(/[?]/g, '\\?')}$`) }) });
const question = (page: Page, label: string) => page.getByRole('group', { name: label, exact: true });
type StoredForm = { title: string; questions: { property: string; required: boolean; show_if: { property: string; any_of: string[] } | null }[] };
const storedForm = async () =>
  (await apiIn<{ database: { views: { id: string; form: StoredForm | null }[] } }>(owner, 'GET', `/api/databases/${db}`)).database.views.find((v) => v.id === formView)!.form!;

/** Picks `option` in the choice question `label`'s picker. */
async function choose(page: Page, label: string, option: string) {
  await question(page, label).getByTestId('db-cell-value').click();
  const list = page.getByRole('listbox', { name: label });
  await list.getByRole('option', { name: option }).click();
  await expect(list).toBeHidden();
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
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Form Ekibi', access: 'closed' })).teamspace.id;
  db = (await seedViewsDb(owner, ts)).id;
  await apiIn(owner, 'PATCH', `/api/databases/${db}/schema`, { ops: [{ op: 'add', property: { name: 'Neden?', type: 'rich_text' } }] });
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'view' });
  const schema = await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'GET', `/api/databases/${db}`);
  props = Object.fromEntries(schema.database.schema.properties.map((p) => [p.name, p.id]));
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('the owner builds a form with a required Durum and a conditional "Neden?" shown when Durum = Engelli', async () => {
  await owner.goto(`/p/${db}`);
  await expect(owner.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await owner.getByTestId('db-add-view').click();
  const added = viewsSaved(owner);
  await owner.getByRole('dialog', { name: 'Görünüm ekle' }).locator('[data-testid="db-add-view-type"][data-type="form"]').click();
  await added;
  await expect(owner.getByTestId('form-builder')).toBeVisible();
  formView = new URL(owner.url()).searchParams.get('v')!;
  // A form asks no filter, sort or "Yeni".
  await expect(owner.getByTestId('db-filter-button')).toHaveCount(0);
  await expect(owner.getByTestId('db-new-row')).toHaveCount(0);

  let saved = viewsSaved(owner);
  await owner.getByRole('textbox', { name: 'Form başlığı' }).fill('Talep formu');
  await owner.getByRole('textbox', { name: 'Form başlığı' }).press('Enter');
  await saved;

  saved = viewsSaved(owner);
  // Each card's controls are named by their question (review M3).
  await card(owner, 'Durum').getByRole('switch', { name: 'Zorunlu: Durum' }).check();
  await saved;

  // "Neden?" is the last question: its condition reads the earlier Durum.
  await card(owner, 'Neden?').getByRole('button', { name: 'Şu durumda göster…' }).click();
  const menu = owner.getByRole('dialog', { name: 'Şu durumda göster…' });
  // Choosing the question saves nothing: a condition with no answer is never stored (review M1).
  let patches = 0;
  const count = (r: import('@playwright/test').Request) => {
    if (r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views`) patches++;
  };
  owner.on('request', count);
  await menu.getByTestId('form-condition-question').selectOption({ label: 'Durum' });
  await expect(menu.getByText('Şu yanıtlardan biri seçilirse')).toBeVisible();
  expect(patches).toBe(0);
  owner.off('request', count);
  saved = viewsSaved(owner);
  await menu.getByRole('checkbox', { name: 'Engelli' }).check();
  await saved;
  await owner.keyboard.press('Escape');
  await expect(card(owner, 'Neden?').getByTestId('form-condition')).toHaveText('Durum: Engelli');

  const form = await storedForm();
  expect(form.title).toBe('Talep formu');
  expect(form.questions.find((q) => q.property === props['Durum'])).toMatchObject({ required: true, show_if: null });
  expect(form.questions.find((q) => q.property === props['Neden?'])).toMatchObject({ show_if: { property: props['Durum'], any_of: ['eng'] } });

  // "Önizle" shows the form as people fill it; "Düzenle" goes back.
  await owner.getByRole('button', { name: 'Önizle' }).click();
  await expect(owner.getByTestId('form-fill')).toBeVisible();
  await expect(owner.getByRole('heading', { name: 'Talep formu' })).toBeVisible();
  await owner.getByRole('button', { name: 'Düzenle' }).click();
  await expect(owner.getByTestId('form-builder')).toBeVisible();
});

test('a viewer sees no builder', async () => {
  await member.goto(`/p/${db}?v=${formView}`);
  await expect(member.getByTestId('form-fill')).toBeVisible({ timeout: 15_000 });
  await expect(member.getByRole('heading', { name: 'Talep formu' })).toBeVisible();
  await expect(member.getByTestId('form-builder')).toHaveCount(0);
  await expect(member.getByRole('button', { name: 'Önizle' })).toHaveCount(0);
  await expect(member.getByRole('textbox', { name: 'Form başlığı' })).toHaveCount(0);
});

test('"Neden?" appears only after choosing Engelli', async () => {
  await member.goto(`/p/${db}?v=${formView}`);
  await expect(member.getByTestId('form-fill')).toBeVisible({ timeout: 15_000 });
  await expect(question(member, 'Durum')).toBeVisible();
  await expect(question(member, 'Neden?')).toHaveCount(0);
  await choose(member, 'Durum', 'Sürüyor');
  await expect(question(member, 'Neden?')).toHaveCount(0);
  await choose(member, 'Durum', 'Engelli');
  await expect(question(member, 'Neden?')).toBeVisible();
  await choose(member, 'Durum', 'Tamamlandı');
  await expect(question(member, 'Neden?')).toHaveCount(0);
});

test('the member fills it: submit without the required answer shows the error; with it, the confirmation; the row appears in the table', async () => {
  await member.goto(`/p/${db}?v=${formView}`);
  await expect(member.getByTestId('form-fill')).toBeVisible({ timeout: 15_000 });
  const title = 'Formdan gelen talep';
  await question(member, 'Ad').getByTestId('db-cell-value').click();
  await member.keyboard.type(title);
  await member.keyboard.press('Enter');

  // Nothing is sent while a required question is empty.
  let sent = 0;
  member.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/responses')) sent++;
  });
  await member.getByRole('button', { name: 'Gönder', exact: true }).click();
  await expect(question(member, 'Durum').getByText('Bu soru zorunlu.')).toBeVisible();
  expect(sent).toBe(0);
  // The focus is on the question's control, which is described by "Zorunlu" and the error (review M2).
  const durum = question(member, 'Durum').getByTestId('db-cell-value');
  await expect(durum).toBeFocused();
  await expect(durum).toHaveAccessibleDescription('Zorunlu Bu soru zorunlu.');

  await choose(member, 'Durum', 'Engelli');
  await expect(question(member, 'Durum').getByText('Bu soru zorunlu.')).toHaveCount(0);
  await member.getByRole('button', { name: 'Gönder', exact: true }).click();
  // "Neden?" showed and is not required: the answer goes.
  await expect(member.getByTestId('form-done')).toHaveText(/Yanıtınız gönderildi\./);
  await expect(member.getByTestId('form-done')).toBeFocused();
  expect(sent).toBe(1);
  await expect(member.getByRole('button', { name: 'Başka bir yanıt gönder' })).toBeVisible();

  // The row is in the table, its Durum the answer, its author the member.
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  const found = await apiIn<{ rows: { id: string; title: string; created_by: string; values: Record<string, unknown> }[] }>(member, 'POST', `/api/databases/${db}/query`, { search: title });
  expect(found.rows.map((r) => [r.title, r.created_by, r.values[props['Durum']!]])).toEqual([[title, memberId, 'eng']]);
  const table = (await apiIn<{ database: { views: { id: string; type: string }[] } }>(member, 'GET', `/api/databases/${db}`)).database.views.find((v) => v.type === 'table')!.id;
  await member.goto(`/p/${db}?v=${table}`);
  await expect(member.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await member.getByTestId('db-search-open').click();
  await member.getByTestId('db-search').fill(title);
  await expect(member.locator(`tr[data-row="${found.rows[0]!.id}"]`)).toContainText(title);
});

test('"Başka bir yanıt gönder" starts an empty form', async () => {
  await member.goto(`/p/${db}?v=${formView}`);
  await expect(member.getByTestId('form-fill')).toBeVisible({ timeout: 15_000 });
  await choose(member, 'Durum', 'Sürüyor');
  await member.getByRole('button', { name: 'Gönder', exact: true }).click();
  await member.getByRole('button', { name: 'Başka bir yanıt gönder' }).click();
  await expect(question(member, 'Durum').getByTestId('db-cell-value')).not.toContainText('Sürüyor');
  // The focus comes back to the first question.
  await expect(question(member, 'Ad').getByTestId('db-cell-value')).toBeFocused();
  await expect(member.getByRole('button', { name: 'Gönder', exact: true })).toBeVisible();
});
