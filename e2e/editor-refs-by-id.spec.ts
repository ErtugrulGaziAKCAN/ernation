import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, comeBack, createWatch, joinViaUi, MEMBER, OWNER, signInViaUi } from './helpers';

// P5b-R46: a page body names pages by id only and each reader's editor draws the titles from the
// sidebar tree, which holds no database rows and no pages under rows. Ids the tree lacks are asked
// from POST /api/pages/titles. A member who can open the database sees a row mention, a page link to a
// row and a page link to a sub-page under a row with their titles; a guest who can read the document
// and nothing of the database sees "Erişilemeyen sayfa" for the same three; a rename of the row
// reaches the member with the next change poll that lists a change (a row's own write moves no
// sequence, so the poll that sees it is the one after the next write; reopening the page asks again).

const GUEST = { email: 'baslik-misafir@ernation.test', name: 'Başlık Misafiri', password: 'e2e-sifre-baslik-1' };
const { watch, errors, unexpected } = createWatch([/^(owner|member|guest) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let contexts: BrowserContext[] = [];
let owner: Page;
let member: Page;
let guest: Page;
let doc = '';
let row = '';
let sub = '';

const bodyOf = (page: Page) => page.getByTestId('editor-body');
async function open(page: Page) {
  await page.goto(`/p/${doc}`);
  await expect(bodyOf(page)).toBeVisible({ timeout: 15_000 });
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const make = async (who: string) => {
    const ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
    contexts.push(ctx);
    const page = await ctx.newPage();
    watch(page, who);
    return page;
  };
  owner = await make('owner');
  member = await make('member');
  guest = await make('guest');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Kimlik Başlıkları', access: 'closed' })).teamspace.id;
  const db = (
    await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Kimlik Görevleri', properties: [] })
  ).page.id;
  row = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'Satır başlığı', values: {} }] })).rows[0]!.id;
  sub = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'page', id: row }, title: 'Satırın alt sayfası' })).page.id;
  doc = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'Başvuru belgesi' })).page.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'view' });
  await apiIn(owner, 'PUT', `/api/pages/${doc}/share`, { principal: `u:${memberId}`, level: 'view' });
  const { url } = await apiIn<{ url: string }>(owner, 'PUT', `/api/pages/${doc}/share`, { principal: GUEST.email, level: 'view' });
  await guest.goto('/login');
  await joinViaUi(guest, url, GUEST);
  await apiIn(owner, 'PUT', `/api/pages/${doc}/content`, {
    mode: 'replace',
    markdown: [`Satır anması <mention-page id="${row}">eski</mention-page> burada.`, `<page-link id="${row}">eski</page-link>`, `<page-link id="${sub}">eski</page-link>`].join('\n'),
  });
});

test.afterAll(async () => {
  for (const c of contexts) await c.close();
  contexts = [];
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('a member who can open the database sees the row mention and both page links with their titles', async () => {
  await open(member);
  await expect(bodyOf(member).getByTestId('mention')).toContainText('Satır başlığı');
  const links = bodyOf(member).getByTestId('page-link-block');
  await expect(links.nth(0)).toContainText('Satır başlığı');
  await expect(links.nth(1)).toContainText('Satırın alt sayfası');
  await expect(links.nth(1)).toHaveAttribute('data-state', 'page');
  await expect(bodyOf(member).getByText('Erişilemeyen sayfa')).toHaveCount(0);
});

test('a reader who can read the document and nothing of the database sees the placeholder three times', async () => {
  await open(guest);
  await expect(bodyOf(guest).getByTestId('mention')).toHaveText('Erişilemeyen sayfa');
  const links = bodyOf(guest).getByTestId('page-link-block');
  await expect(links.nth(0)).toHaveText('Erişilemeyen sayfa');
  await expect(links.nth(1)).toHaveText('Erişilemeyen sayfa');
  await expect(links.nth(1)).toHaveAttribute('data-state', 'missing');
  await expect(bodyOf(guest).getByText('Satır başlığı')).toHaveCount(0);
  await expect(bodyOf(guest).getByText('Satırın alt sayfası')).toHaveCount(0);
});

test('the row’s rename reaches the member’s open document with the next change poll that moves', async () => {
  await apiIn(owner, 'PATCH', `/api/pages/${row}`, { title: 'Yeni satır başlığı' });
  // A row's own write leaves the polled sequence alone (P4-R83 I5); the next change that moves it
  // (here a new page) brings the row's entry with it, and that poll asks the titles again.
  await apiIn(owner, 'POST', '/api/pages', { parent: { kind: 'page', id: doc }, title: 'Sıra hareketi' });
  await comeBack(member);
  await expect(bodyOf(member).getByTestId('mention')).toContainText('Yeni satır başlığı', { timeout: 20_000 });
  await expect(bodyOf(member).getByTestId('page-link-block').nth(0)).toContainText('Yeni satır başlığı');
});
