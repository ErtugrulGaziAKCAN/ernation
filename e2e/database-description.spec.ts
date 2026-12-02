import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// A database's description under its title (P7-R78). The owner adds it in place ("Açıklama ekle",
// Enter saves), changes it and removes it (a blank text); a member who only views the database
// reads it but cannot edit it, and a mentioned page they cannot see reads "Erişilemeyen sayfa"
// (the server sends neither its id nor its title). createWatch fails the run on any console error
// or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;
let db = '';

const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const stored = async () => (await apiIn<{ database: { description: unknown } }>(owner, 'GET', `/api/databases/${db}`)).database.description;
const described = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/pages/${db}` && r.ok());

async function openDb(page: Page) {
  await page.goto(`/p/${db}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('db-table')).toBeVisible();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Açıklama Ekibi', access: 'closed' })).teamspace.id;
  db = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Mekanikler', properties: [] })).page.id;
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('the owner adds, changes and removes the description in place', async () => {
  await openDb(owner);
  const add = owner.getByTestId('db-description-add');
  await expect(add).toHaveText('Açıklama ekle');
  await add.click();
  const field = owner.getByRole('textbox', { name: 'Açıklama' });
  await expect(field).toBeFocused();
  await field.fill('Numaralı GDD mekaniklerinin uygulama durumu.');
  let saved = described(owner);
  await field.press('Enter');
  await saved;
  await expect(owner.getByTestId('db-description')).toHaveText('Numaralı GDD mekaniklerinin uygulama durumu.');
  expect(await stored()).toEqual([text('Numaralı GDD mekaniklerinin uygulama durumu.')]);

  // It stays after a reload; a click edits it, Escape leaves it as it was.
  await openDb(owner);
  await owner.getByRole('button', { name: 'Açıklamayı düzenle' }).click();
  await expect(field).toHaveValue('Numaralı GDD mekaniklerinin uygulama durumu.');
  await field.fill('Vazgeçilen');
  await field.press('Escape');
  await expect(owner.getByTestId('db-description')).toHaveText('Numaralı GDD mekaniklerinin uygulama durumu.');

  // Shift+Enter starts a line; leaving the field saves.
  await owner.getByRole('button', { name: 'Açıklamayı düzenle' }).click();
  await field.fill('İlk satır');
  await field.press('Shift+Enter');
  await field.pressSequentially('İkinci satır');
  saved = described(owner);
  await owner.getByTestId('db-table').click({ position: { x: 5, y: 5 } });
  await saved;
  expect(await stored()).toEqual([text('İlk satır\nİkinci satır')]);

  // A blank text removes it.
  await owner.getByRole('button', { name: 'Açıklamayı düzenle' }).click();
  await field.fill('');
  saved = described(owner);
  await field.press('Enter');
  await saved;
  await expect(owner.getByTestId('db-description-add')).toBeVisible();
  expect(await stored()).toBeNull();
});

test('a member who views the database reads it, cannot edit it, and a page they cannot see reads "Erişilemeyen sayfa"', async ({ browser }) => {
  const memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const member = await memberCtx.newPage();
  watch(member, 'member');
  await signInViaUi(member, MEMBER);
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'view' });
  const ownerId = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const secret = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'private', id: ownerId }, title: 'Sahibin gizli notu' })).page.id;
  await apiIn(owner, 'PATCH', `/api/pages/${db}`, {
    description: [text('Kurallar: '), { type: 'mention', props: { kind: 'page', id: secret, label: 'Sahibin gizli notu' } }],
  });

  const read = member.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === `/api/databases/${db}`);
  await openDb(member);
  expect(await (await read).text()).not.toContain(secret);
  const shown = member.getByTestId('db-description');
  await expect(shown).toContainText('Kurallar:');
  await expect(shown).toContainText('Erişilemeyen sayfa');
  await expect(shown).not.toContainText('Sahibin gizli notu');
  await expect(member.getByRole('button', { name: 'Açıklamayı düzenle' })).toHaveCount(0);
  await expect(member.getByTestId('db-description-add')).toHaveCount(0);
  await memberCtx.close();
});
