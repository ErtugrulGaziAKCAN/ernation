import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, sidebar, signInViaUi } from './helpers';

// Plan 6 Task 7: the Inbox, with two people in two browsers. The owner writes (comments through
// the thread REST routes, an assignment, a share); the member's sidebar badge follows within a
// poll, the panel lists the items grouped by page, and its actions (open, reply, resolve, archive,
// the kinds to show) work against the server. The thread opened from the Inbox is selected by
// `?thread=` (the editor's comment UI selects it; here the address and the server are checked).

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let memberId = '';
let ts = '';
let pageId = '';
let firstThread = '';
const tag = Date.now().toString(36);
const PAGE = `Gelen sayfası ${tag}`;

const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const mentionOf = (id: string) => ({ type: 'mention', props: { kind: 'user', id, label: MEMBER.name, date: '' } });
/** A new page thread by the owner; its id. */
async function thread(on: string, content: unknown[]): Promise<string> {
  const body = { initialComment: { body: [{ type: 'paragraph', content }] }, metadata: { anchor: 'page' } };
  return (await apiIn<{ id: string }>(owner, 'POST', `/api/pages/${on}/threads`, body)).id;
}
const getThread = (on: string, t: string) => apiIn<{ thread: { resolved: boolean; comments: { body: unknown }[] } }>(owner, 'GET', `/api/pages/${on}/threads/${t}`).then((r) => r.thread);

const inboxRow = (page: Page) => sidebar(page).getByRole('button', { name: /^Gelen Kutusu(, .+)?$/ });
const panel = (page: Page) => page.getByRole('dialog', { name: 'Gelen Kutusu' });
async function openInbox(page: Page) {
  if (await panel(page).isVisible()) return panel(page);
  await inboxRow(page).click();
  await expect(panel(page)).toBeVisible();
  return panel(page);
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
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Gelen Ekibi ${tag}`, access: 'open' })).teamspace.id;
  // Everyone may comment here (an open teamspace gives `view`): the member may reply and resolve.
  await apiIn(owner, 'PATCH', `/api/teamspaces/${ts}`, { levels: { everyone: 'comment' } });
  pageId = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: PAGE })).page.id;
  // What earlier specs sent the member goes to the archive: the badge starts at nothing.
  await apiIn(member, 'POST', '/api/inbox/archive', { scope: 'all', archived: true });
  await member.goto('/');
  await expect(sidebar(member)).toBeVisible();
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu');
});

test.afterAll(async () => {
  // The member's kinds to show are back to all, whatever a failed test left.
  await apiIn(member, 'PATCH', `/api/users/${memberId}`, { prefs: { inbox_hidden: null } }).catch(() => {});
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test("the owner mentions the member in a comment; within 15 s the member's badge shows 1; the Inbox lists it under the page; a click opens the page with the thread selected and clears the badge", async () => {
  firstThread = await thread(pageId, [text('Bütçeye bakar mısın '), mentionOf(memberId)]);
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu, 1 okunmamış', { timeout: 15_000 });
  await expect(inboxRow(member).getByTestId('nav-badge')).toHaveText('1');

  const box = await openInbox(member);
  const group = box.getByTestId('inbox-group');
  await expect(group).toHaveCount(1);
  await expect(group.locator('.inbox-group-title')).toHaveText(PAGE);
  const item = group.getByTestId('inbox-item');
  await expect(item).toHaveCount(1);
  await expect(item).toHaveAttribute('data-kind', 'mention');
  await expect(item.getByTestId('inbox-open')).toContainText(`${OWNER.name} sizden bahsetti`);
  await expect(item.getByTestId('inbox-snippet')).toContainText('Bütçeye bakar mısın');
  await expect(item.getByTestId('inbox-dot')).toBeVisible();

  await item.getByTestId('inbox-open').click();
  await expect(member).toHaveURL(new RegExp(`/p/${pageId}\\?thread=${firstThread}$`));
  await expect(member.getByTestId('page-title')).toHaveText(PAGE);
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu');
  await expect(item).toHaveAttribute('data-read', 'true');
  await expect(item.getByTestId('inbox-dot')).toHaveCount(0);
});

test('a reply typed in the Inbox appears in the thread', async () => {
  const box = await openInbox(member);
  const reply = box.getByTestId('inbox-item').getByRole('textbox', { name: 'Yanıtla…' });
  await reply.fill('Inbox’tan yanıt: bakıyorum');
  await reply.press('Enter');
  await expect(reply).toHaveValue('');
  await expect
    .poll(async () => JSON.stringify((await getThread(pageId, firstThread)).comments.map((c) => c.body)))
    .toContain('Inbox’tan yanıt: bakıyorum');
});

test('Çöz in the Inbox resolves the thread', async () => {
  const box = await openInbox(member);
  const resolve = box.getByTestId('inbox-item').getByTestId('inbox-resolve');
  await expect(resolve).toHaveText('Çöz');
  await resolve.click();
  await expect(resolve).toHaveText('Çözüldü');
  await expect(resolve).toBeDisabled();
  await expect.poll(async () => (await getThread(pageId, firstThread)).resolved).toBe(true);
});

test('Tümünü arşivle empties the list; Arşiv lists the items', async () => {
  const box = await openInbox(member);
  await expect(box.getByTestId('inbox-item')).toHaveCount(1);
  await box.getByRole('button', { name: 'Gelen Kutusu seçenekleri' }).click();
  await member.getByRole('menu', { name: 'Gelen Kutusu seçenekleri' }).getByRole('menuitem', { name: 'Tümünü arşivle' }).click();
  await expect(box.getByTestId('inbox-item')).toHaveCount(0);
  await expect(box.getByTestId('inbox-empty')).toContainText('Gelen kutunuz boş');
  await box.getByRole('tab', { name: 'Arşiv' }).click();
  // The archive also holds what earlier specs sent the member (archived in beforeAll).
  const ours = box.locator(`[data-testid="inbox-group"][data-page="${pageId}"]`);
  await expect(ours.locator('.inbox-group-title')).toHaveText(PAGE);
  const archived = ours.getByTestId('inbox-item');
  await expect(archived).toHaveCount(1);
  await expect(archived).toHaveAttribute('data-kind', 'mention');
  // Arşivden çıkar brings it back to the Inbox.
  await archived.hover();
  await archived.getByRole('button', { name: 'Arşivden çıkar' }).click();
  await expect(ours).toHaveCount(0);
  await box.getByRole('tab', { name: 'Gelen Kutusu' }).click();
  await expect(box.getByTestId('inbox-item')).toHaveCount(1);
  await member.keyboard.press('Escape');
});

test('hiding Atamalar hides the assignment and lowers the count', async () => {
  const db = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'page', id: pageId }, title: `Görevler ${tag}`, properties: [{ name: 'Sorumlu', type: 'people' }],
  });
  const sorumlu = db.database.schema.properties.find((p) => p.name === 'Sorumlu')!.id;
  await apiIn(owner, 'POST', `/api/databases/${db.page.id}/rows`, { rows: [{ title: `Rapor ${tag}`, values: { [sorumlu]: [memberId] } }] });
  await thread(pageId, [text('Bir de buna '), mentionOf(memberId)]);
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu, 2 okunmamış', { timeout: 15_000 });

  const box = await openInbox(member);
  const assigned = box.locator('[data-testid="inbox-item"][data-kind="assigned"]');
  await expect(assigned).toHaveCount(1);
  await expect(assigned.getByTestId('inbox-open')).toContainText(`${OWNER.name} sizi “Sorumlu” alanına ekledi`);
  await box.getByRole('button', { name: 'Gelen Kutusu seçenekleri' }).click();
  const menu = member.getByRole('menu', { name: 'Gelen Kutusu seçenekleri' });
  await expect(menu.getByRole('menuitemcheckbox')).toHaveText(['Bahsetmeler', 'Yorumlar ve yanıtlar', 'Atamalar', 'Paylaşımlar']);
  await menu.getByRole('menuitemcheckbox', { name: 'Atamalar' }).click();
  await expect(menu.getByRole('menuitemcheckbox', { name: 'Atamalar' })).toHaveAttribute('aria-checked', 'false');
  await expect(assigned).toHaveCount(0);
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu, 1 okunmamış');
  // Shown again: back in the list and the count.
  await menu.getByRole('menuitemcheckbox', { name: 'Atamalar' }).click();
  await expect(assigned).toHaveCount(1);
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu, 2 okunmamış');
  await member.keyboard.press('Escape');
  await member.keyboard.press('Escape');
});

test('a comment on a row opens the row in the peek with the thread selected (F27)', async () => {
  const db = await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: pageId }, title: `Satırlar ${tag}`, properties: [] });
  const [row] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db.page.id}/rows`, { rows: [{ title: `Satır ${tag}` }] })).rows;
  const t = await thread(row!.id, [text('Bu satıra bak '), mentionOf(memberId)]);
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu, 3 okunmamış', { timeout: 15_000 });
  const box = await openInbox(member);
  const group = box.locator(`[data-testid="inbox-group"][data-page="${row!.id}"]`);
  await expect(group.locator('.inbox-group-title')).toHaveText(`Satır ${tag}`);
  // Its parent (the database) is visible to the member: its title stands beside the row's.
  await expect(group.locator('.inbox-group-parent')).toHaveText(`Satırlar ${tag}`);
  await group.getByTestId('inbox-open').click();
  await expect(member).toHaveURL(new RegExp(`/p/${db.page.id}\\?peek=${row!.id}&thread=${t}$`));
  await expect(member.getByTestId('peek')).toBeVisible();
  await expect(member.getByTestId('peek').getByTestId('page-title')).toHaveText(`Satır ${tag}`);
  await expect(inboxRow(member)).toHaveAccessibleName('Gelen Kutusu, 2 okunmamış');
});
