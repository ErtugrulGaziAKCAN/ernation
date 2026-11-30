import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 3 Task 10: version history (parity 2.17). The page room saves a version 3 s after the last
// edit here (e2e/serve.mjs shortens the 2 min); the owner opens "Geçmiş", previews an older
// version read-only in the editor, copies from it, restores it, and the member editing the same
// page sees the restored text. "Değişiklikleri göster" marks what a version added, changed and
// removed. A viewer sees no "Geçmiş".

// The lock test asks for a restore of a locked page on purpose (409 page_locked).
const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/, /^owner 409 POST \/api\/pages\/[0-9a-f-]+\/history\/[0-9a-f-]+\/restore$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
let memberId = '';
let MOD = 'Control';
const mac = process.platform === 'darwin';

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const panelOf = (page: Page) => page.getByTestId('history-panel');
const historyButton = (page: Page) => page.getByTestId('topbar').getByRole('button', { name: 'Geçmiş', exact: true });
const rowsOf = (page: Page) => panelOf(page).locator('.history-row');
/** The block (its `.bn-block-outer`) whose own content shows `text`. */
const blockWithText = (page: Page, text: string) =>
  bodyOf(page).locator('.bn-block-outer', { has: page.locator(`> .bn-block > .bn-block-content:has-text("${text}")`) });

async function newPage(title: string): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title })).page.id;
}

async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

/** Puts the caret at the end of the block showing `text`. */
async function caretAtEnd(page: Page, text: string) {
  await blockWithText(page, text).locator('.bn-inline-content').first().click();
  await page.keyboard.press(mac ? 'Meta+ArrowRight' : 'End');
}

/** Waits until the page has `n` saved versions (the room saves one 3 s after the last edit here). */
async function versions(id: string, n: number) {
  await expect
    .poll(async () => (await apiIn<{ versions: unknown[] }>(owner, 'GET', `/api/pages/${id}/history`)).versions.length, { timeout: 20_000 })
    .toBe(n);
}

/** Each block's text, without other people's cursor labels. */
const texts = (page: Page) =>
  bodyOf(page).evaluate((el) =>
    [...el.querySelectorAll('.bn-block-content')].map((b) => {
      const copy = b.cloneNode(true) as HTMLElement;
      for (const c of copy.querySelectorAll('.bn-collaboration-cursor__base')) c.remove();
      return copy.textContent ?? '';
    }),
  );

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  await ownerCtx.grantPermissions(['clipboard-read', 'clipboard-write']);
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  MOD = (await owner.evaluate(() => /mac/i.test(navigator.platform))) ? 'Meta' : 'Control';
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Geçmiş Ekibi', access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('edit, wait for a snapshot, open history, preview the older version, copy a block from it, restore it; the second person sees the restored text', async () => {
  const id = await newPage('Sürümlü not');
  await open(owner, id);
  await open(member, id);
  await bodyOf(owner).locator('.bn-inline-content').first().click();
  await owner.keyboard.type('Birinci sürüm');
  await versions(id, 1);
  await caretAtEnd(owner, 'Birinci sürüm');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('İkinci satır');
  await versions(id, 2);
  await expect(bodyOf(member)).toContainText('İkinci satır');

  // The panel: newest first, the date and who edited.
  await historyButton(owner).click();
  await expect(panelOf(owner).getByRole('heading', { name: 'Sürüm geçmişi' })).toBeVisible();
  await expect(rowsOf(owner)).toHaveCount(2);
  await expect(rowsOf(owner).first()).toContainText(OWNER.name);
  // The older version, read-only in the editor; the member's page stays live.
  await rowsOf(owner).nth(1).click();
  await expect(rowsOf(owner).nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(rowsOf(owner).first()).not.toHaveAttribute('aria-current');
  await expect.poll(() => texts(owner)).toEqual(['Birinci sürüm']);
  // A screen reader hears which version is shown, read-only.
  const status = panelOf(owner).getByTestId('history-status');
  await expect(status).toHaveAttribute('aria-live', 'polite');
  await expect(status).toHaveText(/^.+ sürümü gösteriliyor \(salt okunur\)\.$/);
  await expect(status).toContainText((await rowsOf(owner).nth(1).locator('.history-date').textContent())!);
  await expect(bodyOf(owner)).toHaveAttribute('contenteditable', 'false');
  await expect(bodyOf(member)).toContainText('İkinci satır');

  // Copy its block, close the preview and paste it into the live page.
  await blockWithText(owner, 'Birinci sürüm').locator('.bn-inline-content').first().click({ clickCount: 3 });
  await owner.keyboard.press(`${MOD}+c`);
  await panelOf(owner).getByRole('button', { name: 'Kapat' }).click();
  await expect(panelOf(owner)).toHaveCount(0);
  await expect.poll(() => texts(owner)).toEqual(['Birinci sürüm', 'İkinci satır']);
  await caretAtEnd(owner, 'İkinci satır');
  await owner.keyboard.press('Enter');
  await owner.keyboard.press(`${MOD}+v`);
  await expect.poll(() => texts(member), { timeout: 5_000 }).toEqual(['Birinci sürüm', 'İkinci satır', 'Birinci sürüm']);

  // Restore the older version: asked first, then the live page holds it, for both people. (The
  // paste may already have its own version: the oldest row is the last.)
  await historyButton(owner).click();
  await rowsOf(owner).last().click();
  await expect.poll(() => texts(owner)).toEqual(['Birinci sürüm']);
  await panelOf(owner).getByRole('button', { name: 'Geri yükle' }).click();
  const confirm = owner.getByRole('dialog', { name: 'Bu sürüm geri yüklensin mi? Şu anki içerik de geçmişte kalır.' });
  await confirm.getByRole('button', { name: 'Geri yükle' }).click();
  await expect(panelOf(owner)).toHaveCount(0);
  await expect.poll(() => texts(member), { timeout: 5_000 }).toEqual(['Birinci sürüm']);
  await expect.poll(() => texts(owner)).toEqual(['Birinci sürüm']);
  await expect(bodyOf(owner)).toHaveAttribute('contenteditable', 'true');

  // History: the state before the restore (with the paste) was kept, and the restore names its source's date.
  await historyButton(owner).click();
  await expect(rowsOf(owner)).toHaveCount(4);
  await expect(rowsOf(owner).first()).toContainText('Geri yüklendi:');
  await rowsOf(owner).nth(1).click();
  await expect.poll(() => texts(owner)).toEqual(['Birinci sürüm', 'İkinci satır', 'Birinci sürüm']);
  await owner.keyboard.press('Escape');
  await expect(panelOf(owner)).toHaveCount(0);
  await expect.poll(() => texts(owner)).toEqual(['Birinci sürüm']);

  // The member types on after it.
  await caretAtEnd(member, 'Birinci sürüm');
  await member.keyboard.type(' ve devamı');
  await expect(bodyOf(owner)).toContainText('Birinci sürüm ve devamı', { timeout: 2_000 });
  // The D1 copy has it.
  await expect
    .poll(async () => (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content`)).content, { timeout: 10_000 })
    .toBe('Birinci sürüm ve devamı');
});

test('show changes marks the difference', async () => {
  const id = await newPage('Değişen not');
  await open(owner, id);
  await bodyOf(owner).locator('.bn-inline-content').first().click();
  await owner.keyboard.type('Alfa');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('Beta');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('Gama');
  await versions(id, 1);
  // Gama goes (its line emptied, then joined to Beta), Beta changes, Delta is new.
  await caretAtEnd(owner, 'Gama');
  for (let i = 0; i < 'Gama'.length + 1; i++) await owner.keyboard.press('Backspace');
  await owner.keyboard.type(' değişti');
  await owner.keyboard.press('Enter');
  await owner.keyboard.type('Delta');
  await expect.poll(() => texts(owner)).toEqual(['Alfa', 'Beta değişti', 'Delta']);
  await versions(id, 2);

  await historyButton(owner).click();
  await expect(rowsOf(owner)).toHaveCount(2);
  await panelOf(owner).getByRole('checkbox', { name: 'Değişiklikleri göster' }).check();
  await rowsOf(owner).first().click();
  const body = bodyOf(owner);
  await expect(body.locator('.ern-diff-added')).toHaveCount(1);
  await expect(body.locator('.ern-diff-added')).toContainText('Delta');
  await expect(body.locator('.ern-diff-changed')).toHaveCount(1);
  await expect(body.locator('.ern-diff-changed')).toContainText('Beta değişti');
  await expect(body.locator('.ern-diff-removed del')).toHaveText('Gama');
  // Not colour alone: a word for screen readers before each mark, and a bar and glyph of its own shape.
  await expect(body.locator('.ern-diff-label')).toHaveText(['Değişti', 'Eklendi', 'Silindi: ']);
  const cue = (sel: string, pseudo: string, prop: string) =>
    body.locator(sel).first().evaluate((el, [p, q]) => getComputedStyle(el, p).getPropertyValue(q), [pseudo, prop] as const);
  expect(await cue('.ern-diff-added > .bn-block', '::before', 'content')).toContain('+');
  expect(await cue('.ern-diff-changed > .bn-block', '::before', 'content')).toContain('~');
  expect(await cue('.ern-diff-removed', '::before', 'content')).toContain('−');
  expect(await cue('.ern-diff-added > .bn-block', '', 'box-shadow')).toMatch(/inset/);
  expect(await cue('.ern-diff-changed > .bn-block', '', 'background-image')).toMatch(/repeating-linear-gradient/);
  expect(await cue('.ern-diff-removed', '', 'border-left-style')).toBe('dotted');
  await expect(blockWithText(owner, 'Alfa')).not.toHaveClass(/ern-diff/);
  // Off again: the version alone.
  await panelOf(owner).getByRole('checkbox', { name: 'Değişiklikleri göster' }).uncheck();
  await expect(body.locator('.ern-diff-added, .ern-diff-changed, .ern-diff-removed')).toHaveCount(0);
  await expect.poll(() => texts(owner)).toEqual(['Alfa', 'Beta değişti', 'Delta']);
  // The oldest version has nothing before it: shown without marks.
  await panelOf(owner).getByRole('checkbox', { name: 'Değişiklikleri göster' }).check();
  await rowsOf(owner).nth(1).click();
  await expect.poll(() => texts(owner)).toEqual(['Alfa', 'Beta', 'Gama']);
  await expect(body.locator('.ern-diff-added, .ern-diff-changed, .ern-diff-removed')).toHaveCount(0);
  await owner.keyboard.press('Escape');
});

test('restoring a locked page says it is locked, and changes nothing', async () => {
  const id = await newPage('Kilitli sürümler');
  await open(owner, id);
  await bodyOf(owner).locator('.bn-inline-content').first().click();
  await owner.keyboard.type('Kilitlenecek metin');
  await versions(id, 1);
  await apiIn(owner, 'PATCH', `/api/pages/${id}`, { locked: true });
  await historyButton(owner).click();
  await rowsOf(owner).first().click();
  await panelOf(owner).getByRole('button', { name: 'Geri yükle' }).click();
  await owner.getByRole('dialog', { name: 'Bu sürüm geri yüklensin mi? Şu anki içerik de geçmişte kalır.' }).getByRole('button', { name: 'Geri yükle' }).click();
  await expect(owner.locator('.toast')).toHaveText('Sayfa kilitli; önce kilidi açın.');
  await expect(owner.locator('.toast')).not.toHaveText(/aynı anda/);
  expect((await apiIn<{ versions: unknown[] }>(owner, 'GET', `/api/pages/${id}/history`)).versions).toHaveLength(1);
  await owner.keyboard.press('Escape');
  await apiIn(owner, 'PATCH', `/api/pages/${id}`, { locked: false });
});

test('a viewer sees no "Geçmiş"; an editor sees it in the "⋯" menu too, and an empty history says how versions are saved', async () => {
  const id = await newPage('Okunan not');
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'view' });
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `tm:${ts}`, level: 'none' });
  await open(member, id);
  await expect(member.getByTestId('read-only-chip')).toBeVisible();
  await expect(historyButton(member)).toHaveCount(0);
  await member.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await expect(member.getByRole('menuitem', { name: 'Sürüm geçmişi' })).toHaveCount(0);
  await member.keyboard.press('Escape');

  await open(owner, id);
  await owner.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await owner.getByRole('menuitem', { name: 'Sürüm geçmişi' }).click();
  await expect(panelOf(owner)).toContainText(
    'Henüz kayıtlı sürüm yok. Sürümler düzenlerken 10 dakikada bir ve son düzenlemeden 2 dakika sonra kaydedilir.',
  );
  await expect(historyButton(owner)).toHaveAttribute('aria-pressed', 'true');
  await historyButton(owner).click();
  await expect(panelOf(owner)).toHaveCount(0);
});
