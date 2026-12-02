import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 6 Task 5: the comments panel ("Yorumlar": open count, Açık / Çözülmüş, Kişi, a click scrolls
// to the thread, "Bağlamı silinmiş"), the page discussion under the title, "Sayfayı özelleştir"
// (Sayfa tartışmaları, Satır içi yorumlar: margin threads or bubbles), property comments on a row
// page and in the side peek, and `?thread=` / `?peek=…&thread=` addresses. Two browsers (owner and
// member); every thread write goes over REST, so no socket is ever closed with 4400.

const GUEST = { email: 'misafir@ernation.test', name: 'Misafir Kişi', password: 'e2e-sifre-misafir-1' };

const { watch, errors, unexpected } = createWatch([/^(owner|member|guest) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';

const editorOf = (page: Page, scope: Page | ReturnType<Page['getByTestId']> = page) => scope.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body').first();
const toolbar = (page: Page) => page.locator('.ern-toolbar');
const composer = (page: Page) => page.getByTestId('comment-composer');
const marked = (page: Page, text: string) => bodyOf(page).locator('.bn-thread-mark:not([data-orphan="true"])', { hasText: text });
const panel = (page: Page) => page.getByTestId('comments-panel');
const panelThreads = (page: Page) => panel(page).getByTestId('comments-panel-thread');
const commentsButton = (page: Page) => page.getByTestId('topbar').getByTestId('comments-button');
const blockOf = (page: Page, text: string) =>
  bodyOf(page).locator('.bn-block-outer', { has: page.locator(`> .bn-block > .bn-block-content:has-text("${text}"), > .bn-block > .react-renderer > .bn-block-content:has-text("${text}")`) });

async function recordCloses(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __wsCloses: number[] };
    w.__wsCloses = [];
    const Base = window.WebSocket;
    class Recording extends Base {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        super.addEventListener('close', (e) => w.__wsCloses.push((e as CloseEvent).code));
      }
    }
    window.WebSocket = Recording as typeof WebSocket;
  });
}
const closes = (page: Page) => page.evaluate(() => (window as unknown as { __wsCloses?: number[] }).__wsCloses ?? []);

async function newPage(title: string): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title })).page.id;
}
async function write(id: string, markdown: string) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
}
async function open(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByTestId('page-editor').first()).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}
const body = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }];
type Wire = { id: string; resolved: boolean };
const threadIdOf = (page: Page, text: string) =>
  bodyOf(page).evaluate((root, want) => {
    const hit = [...root.querySelectorAll<HTMLElement>('.bn-thread-mark')].find((el) => el.textContent?.includes(want));
    if (!hit) throw new Error(`no thread on "${want}"`);
    return hit.dataset.bnThreadId!;
  }, text);

/** Selects `word` in the block showing `block` (a DOM range the editor reads, as a mouse selection would). */
async function selectWord(page: Page, block: string, word: string) {
  const line = blockOf(page, block).locator('.bn-inline-content').first();
  await line.scrollIntoViewIfNeeded();
  await line.click();
  const want = await bodyOf(page).evaluate(
    (root, { block, word }) => {
      const content = [...root.querySelectorAll('.bn-block-content')].find((el) => el.textContent?.includes(block))!;
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent!.indexOf(word);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + word.length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(r);
        return getSelection()!.toString();
      }
      throw new Error(`no "${word}"`);
    },
    { block, word },
  );
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(want);
}

/** A text comment on `word` from the selection toolbar's "Yorum"; its thread id. */
async function commentOn(page: Page, block: string, word: string, text: string): Promise<string> {
  await selectWord(page, block, word);
  await toolbar(page).getByRole('button', { name: 'Yorum', exact: true }).click();
  const box = composer(page).locator('[contenteditable="true"]');
  await expect(box).toBeVisible();
  await box.click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await expect(composer(page)).toHaveCount(0);
  await expect(marked(page, word)).toBeVisible();
  return threadIdOf(page, word);
}

/** "⋯ › Sayfayı özelleştir" and one of its choices. */
async function customize(page: Page, field: 'comments-top' | 'comments-inline', value: string) {
  await page.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' }).click();
  await page.getByRole('menuitem', { name: 'Sayfayı özelleştir' }).click();
  const dialog = page.getByRole('dialog', { name: 'Sayfayı özelleştir' });
  await expect(dialog.getByTestId('customize-page')).toBeVisible();
  const saved = page.waitForResponse((r) => r.request().method() === 'PATCH' && /\/api\/pages\/[^/]+$/.test(new URL(r.url()).pathname) && r.ok());
  await dialog.getByTestId(`customize-${field}`).selectOption(value);
  await saved;
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
}

test.beforeAll(async ({ browser }) => {
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  for (const [page, who] of [[owner, 'owner'], [member, 'member']] as const) {
    watch(page, who);
    await recordCloses(page);
  }
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Yorum Paneli ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
});

test.afterAll(async () => {
  for (const page of [owner, member]) expect(await closes(page), 'no socket closed with 4400').not.toContain(4400);
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

let main = '';
let ownerThread = '';
let memberThread = '';
const FILLER = Array.from({ length: 50 }, (_, i) => `Ara satır ${i + 1}.`);

test('the Yorumlar button shows 2 open; the panel lists both; resolving one moves it to Çözülmüş', async () => {
  main = await newPage('Yorum paneli');
  await write(main, ['Birinci satır yorumlu.', 'İkinci satır da yorumlu.', ...FILLER, 'En alttaki satır burada.'].join('\n\n'));
  await open(owner, `/p/${main}`);
  await open(member, `/p/${main}`);
  ownerThread = await commentOn(owner, 'Birinci satır', 'Birinci', 'Sahibin notu');
  memberThread = await commentOn(member, 'İkinci satır', 'İkinci', 'Üyenin notu');
  await expect(commentsButton(owner)).toContainText('2');
  await expect(commentsButton(owner)).toHaveAccessibleName('Yorumlar, 2 açık yorum');
  await commentsButton(owner).click();
  await expect(panel(owner)).toBeVisible();
  await expect(panelThreads(owner)).toHaveCount(2);
  // Document order: the first line's thread first, under its quote.
  await expect(panelThreads(owner).first()).toHaveAttribute('data-thread-id', ownerThread);
  await expect(panelThreads(owner).first().getByTestId('comments-panel-quote')).toHaveText('“Birinci”');
  await expect(panelThreads(owner).nth(1)).toContainText('Üyenin notu');
  // Çöz from the thread's menu: it leaves "Açık" for "Çözülmüş", and the count follows.
  const mine = panelThreads(owner).filter({ hasText: 'Sahibin notu' });
  await mine.getByRole('button', { name: 'Dizi işlemleri' }).click();
  await owner.getByRole('menuitem', { name: 'Çöz' }).click();
  await expect(panelThreads(owner)).toHaveCount(1);
  await expect(panelThreads(owner)).toHaveAttribute('data-thread-id', memberThread);
  await expect(commentsButton(owner)).toContainText('1');
  await panel(owner).getByTestId('comments-tab-resolved').click();
  await expect(panelThreads(owner)).toHaveCount(1);
  await expect(panelThreads(owner)).toHaveAttribute('data-thread-id', ownerThread);
  await expect(panelThreads(owner)).toContainText('Sahip Kişi çözdü');
  await expect(marked(owner, 'Birinci')).toHaveCount(0);
});

test("the Kişi filter keeps the member's thread only", async () => {
  await apiIn(owner, 'POST', `/api/pages/${main}/threads/${ownerThread}/unresolve`);
  await panel(owner).getByTestId('comments-tab-open').click();
  await expect(panelThreads(owner)).toHaveCount(2);
  const person = panel(owner).getByTestId('comments-person');
  await expect(person.locator('option')).toHaveText(['Herkes', OWNER.name, MEMBER.name]);
  await person.selectOption({ label: MEMBER.name });
  await expect(panelThreads(owner)).toHaveCount(1);
  await expect(panelThreads(owner)).toHaveAttribute('data-thread-id', memberThread);
  await person.selectOption({ label: 'Herkes' });
  await expect(panelThreads(owner)).toHaveCount(2);
});

test('a click in the panel scrolls to the highlighted text', async () => {
  const last = await commentOn(owner, 'En alttaki satır', 'alttaki', 'En alttaki not');
  await owner.getByTestId('page-view').evaluate((el) => (el.scrollTop = 0));
  const mark = marked(owner, 'alttaki');
  await expect(mark).not.toBeInViewport();
  const item = panel(owner).locator(`[data-testid="comments-panel-thread"][data-thread-id="${last}"]`);
  await item.getByTestId('comments-panel-quote').click();
  await expect(mark).toBeInViewport();
  await expect(item).toHaveAttribute('data-selected', 'true');
  await expect(owner.locator('.bn-thread-mark-selected', { hasText: 'alttaki' }).first()).toBeVisible();
});

test('a page discussion comment appears under the title in the other browser', async () => {
  await commentsButton(owner).click();
  await expect(panel(owner)).toHaveCount(0);
  await owner.getByTestId('page-view').evaluate((el) => (el.scrollTop = 0));
  // No discussion yet: nothing under the title until "Yorum ekle" among the title's hover controls.
  await expect(owner.getByTestId('page-discussion')).toHaveCount(0);
  await owner.getByTestId('page-title').hover();
  await owner.getByTestId('page-comment-add').click();
  const discussion = owner.getByTestId('page-discussion');
  await discussion.getByTestId('page-discussion-composer').locator('[contenteditable="true"]').click();
  await owner.keyboard.type('Bu sayfa hakkında genel bir not');
  await owner.keyboard.press('Enter');
  await expect(discussion.getByTestId('comment-thread')).toContainText('Bu sayfa hakkında genel bir not');
  // Posted: the new thread is selected and its reply box has the focus (review round 1).
  await expect(discussion.locator('.bn-thread-composer [contenteditable="true"]')).toBeFocused();
  // Under the title, above the body, in the member's open page too.
  const theirs = member.getByTestId('page-discussion');
  await expect(theirs.getByTestId('comment-thread')).toContainText('Bu sayfa hakkında genel bir not', { timeout: 5_000 });
  const order = await member.evaluate(() => {
    const title = document.querySelector('[data-testid="page-title"]')!.getBoundingClientRect().bottom;
    const discussion = document.querySelector('[data-testid="page-discussion"]')!.getBoundingClientRect();
    const firstLine = document.querySelector('[data-testid="editor-body"] .bn-block-content')!.getBoundingClientRect().top;
    return discussion.top >= title && discussion.bottom <= firstLine;
  });
  expect(order).toBe(true);
  // The page thread counts as open: 3 text threads + 1 discussion.
  await expect(commentsButton(member)).toContainText('4');
});

test('Sayfayı özelleştir › Sayfa tartışmaları: Kapalı hides the discussion for everyone; the panel still lists it', async () => {
  await customize(owner, 'comments-top', 'off');
  await expect(owner.getByTestId('page-discussion')).toHaveCount(0);
  await open(member, `/p/${main}`);
  await expect(bodyOf(member)).toContainText('Birinci satır');
  await expect(member.getByTestId('page-discussion')).toHaveCount(0);
  await commentsButton(member).click();
  // Page threads come first in the panel.
  await expect(panelThreads(member).first()).toContainText('Bu sayfa hakkında genel bir not');
  await commentsButton(member).click();
  // Back on for the next tests.
  await customize(owner, 'comments-top', 'show');
  await expect(owner.getByTestId('page-discussion')).toBeVisible();
});

test('Yalnız simge shows a bubble at the block instead of the margin thread; at 1,280 px the margin falls back to bubbles', async () => {
  await owner.setViewportSize({ width: 1920, height: 1080 });
  await open(owner, `/p/${main}`);
  const margin = owner.getByTestId('comment-margin');
  const inMargin = margin.locator(`.ern-margin-thread[data-thread-id="${ownerThread}"]`);
  await expect(inMargin).toBeVisible();
  await expect(inMargin).toContainText('Sahibin notu');
  await expect(owner.getByTestId('comment-bubble')).toHaveCount(0);
  // Beside the text: right of the text column, at the commented line's height.
  const box = await inMargin.boundingBox();
  const line = await marked(owner, 'Birinci').boundingBox();
  const column = await owner.getByTestId('page-column').boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(column!.x + column!.width);
  expect(Math.abs(box!.y - line!.y)).toBeLessThan(40);
  // A click on the commented text selects the margin thread (no floating thread over the text).
  await marked(owner, 'Birinci').click();
  await expect(owner.locator('.ern-margin-thread[data-selected="true"]')).toHaveAttribute('data-thread-id', ownerThread);
  await expect(owner.locator('.bn-thread-composer')).toHaveCount(1);
  await customize(owner, 'comments-inline', 'minimal');
  await expect(owner.getByTestId('comment-margin')).toHaveCount(0);
  const bubble = owner.getByTestId('comment-bubble').first();
  await expect(bubble).toBeVisible();
  await expect(owner.getByTestId('comment-bubble')).toHaveCount(3);
  // A bubble opens its block's thread as the floating thread.
  await owner.locator(`[data-testid="comment-bubble"][data-block-id]`).first().click();
  await expect(owner.locator('[data-testid="comment-thread"]', { hasText: 'Sahibin notu' })).toBeVisible();
  await owner.keyboard.press('Escape');
  await customize(owner, 'comments-inline', 'margin');
  await expect(owner.getByTestId('comment-margin').locator(`.ern-margin-thread[data-thread-id="${ownerThread}"]`)).toBeVisible();
  await owner.setViewportSize({ width: 1280, height: 800 });
  await expect(owner.getByTestId('comment-margin')).toHaveCount(0);
  await expect(owner.getByTestId('comment-bubble')).toHaveCount(3);
});

let db = '';
let row = '';
let durum = '';

test('on a row page a comment on Durum shows a count next to it; the title property has no comment icon', async () => {
  const made = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string; type: string }[] } } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'teamspace', id: ts },
    title: 'Görev listesi',
    properties: [
      { name: 'Durum', type: 'select', config: { options: [{ id: 'acik', name: 'Açık iş', color: 'blue' }] } },
      { name: 'Not', type: 'rich_text' },
    ],
  });
  db = made.page.id;
  const props = made.database.schema.properties;
  durum = props.find((p) => p.name === 'Durum')!.id;
  const title = props.find((p) => p.type === 'title')!.id;
  row = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'Görev A', values: { [durum]: 'acik' } }] })).rows[0]!.id;
  await open(owner, `/p/${row}`);
  const prop = owner.locator(`[data-testid="row-properties"] .row-prop[data-property="${durum}"]`);
  await expect(prop).toBeVisible();
  const button = prop.getByTestId('property-comment-button');
  await prop.hover();
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute('data-count', '0');
  await button.click();
  const popover = owner.getByTestId('property-comment-popover');
  await popover.getByTestId('property-comment-composer').locator('[contenteditable="true"]').click();
  await owner.keyboard.type('Durum doğru mu?');
  await owner.keyboard.press('Enter');
  await expect(popover.getByTestId('comment-thread')).toContainText('Durum doğru mu?');
  // Posted: focus goes to the new thread's reply box, not to the page's top (review round 1).
  await expect(popover.locator('.bn-thread-composer [contenteditable="true"]')).toBeFocused();
  // A property with a thread still takes another one: "Yorum ekle…" under the threads.
  await popover.getByTestId('property-comment-new').click();
  await popover.getByTestId('property-comment-composer').locator('[contenteditable="true"]').click();
  await owner.keyboard.type('Ayrı bir not');
  await owner.keyboard.press('Enter');
  await expect(popover.getByTestId('comment-thread')).toHaveCount(2);
  await expect(popover.getByTestId('comment-thread').nth(1).locator('.bn-thread-composer [contenteditable="true"]')).toBeFocused();
  await owner.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await owner.mouse.move(4, 4);
  await expect(button).toHaveAttribute('data-count', '2');
  await expect(button).toBeVisible();
  await expect(button).toHaveText('2');
  // No comment place for the title, none for an empty value.
  await expect(owner.locator(`[data-testid="property-comment-button"][data-property="${title}"]`)).toHaveCount(0);
  const empty = owner.locator(`[data-testid="row-properties"] .row-prop`, { hasText: 'Not' });
  await empty.hover();
  await expect(empty.getByTestId('property-comment-button')).toHaveCount(0);
  // The panel lists it under the property's name.
  await commentsButton(owner).click();
  await expect(panelThreads(owner)).toHaveCount(2);
  await expect(panelThreads(owner).getByTestId('comments-panel-quote')).toHaveText(['Durum', 'Durum']);
  await commentsButton(owner).click();
});

test('after an AI replaces the body, the thread stays in the panel with its quote and no highlight', async () => {
  const id = await newPage('Yeniden yazılacak');
  await write(id, 'Bu cümle birazdan değişecek.');
  await open(owner, `/p/${id}`);
  const thread = await commentOn(owner, 'Bu cümle', 'birazdan', 'Bu kelimeye dikkat');
  // An agent (MCP / REST) replaces the whole body.
  await write(id, 'Tamamen yeni bir metin.');
  await expect(bodyOf(owner)).toContainText('Tamamen yeni bir metin.');
  await expect(bodyOf(owner).locator('.bn-thread-mark')).toHaveCount(0);
  await commentsButton(owner).click();
  const orphans = panel(owner).getByTestId('comments-panel-orphans');
  await expect(orphans).toContainText('Bağlamı silinmiş');
  const item = orphans.getByTestId('comments-panel-thread');
  await expect(item).toHaveAttribute('data-thread-id', thread);
  await expect(item.getByTestId('comments-panel-quote')).toHaveText('“birazdan”');
  await expect(item).toContainText('Bu kelimeye dikkat');
  await commentsButton(owner).click();
});

test('/p/<id>?thread=<t> opens with that thread selected', async () => {
  await member.goto(`/p/${main}?thread=${memberThread}`);
  await expect(panel(member)).toBeVisible({ timeout: 15_000 });
  const item = panel(member).locator(`[data-testid="comments-panel-thread"][data-thread-id="${memberThread}"]`);
  await expect(item).toHaveAttribute('data-selected', 'true');
  await expect(member.locator('.bn-thread-mark-selected', { hasText: 'İkinci' }).first()).toBeVisible();
  await expect(marked(member, 'İkinci')).toBeInViewport();
  // Closed: `?thread=` leaves the address (a reload does not reopen it; the same link opens it again).
  await panel(member).getByTestId('comments-panel-close').click();
  await expect.poll(() => new URL(member.url()).search).toBe('');
  await member.goto(`/p/${main}?thread=${memberThread}`);
  await expect(panel(member).locator(`[data-thread-id="${memberThread}"][data-testid="comments-panel-thread"]`)).toHaveAttribute('data-selected', 'true', { timeout: 15_000 });
  await panel(member).getByTestId('comments-panel-close').click();
});

test('a row opened in the side peek shows the Yorumlar button, the discussion under its properties and a property comment; ?peek=<row>&thread=<t> opens the peek with that thread selected', async () => {
  await owner.goto(`/p/${db}?peek=${row}`);
  const peek = owner.getByTestId('peek');
  await expect(peek).toHaveAttribute('data-mode', 'side');
  await expect(editorOf(owner, peek)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  // The peek header's "Yorumlar" with the row's open count (the Durum thread).
  await expect(peek.getByTestId('peek-comments')).toContainText('2');
  // The property's count, and a discussion started from the title's "Yorum ekle", under the properties.
  await expect(peek.locator(`.row-prop[data-property="${durum}"]`).getByTestId('property-comment-button')).toHaveText('2');
  await peek.getByTestId('page-title').hover();
  await peek.getByTestId('page-comment-add').click();
  const discussion = peek.getByTestId('page-discussion');
  await discussion.getByTestId('page-discussion-composer').locator('[contenteditable="true"]').click();
  await owner.keyboard.type('Peek içinden not');
  await owner.keyboard.press('Enter');
  await expect(discussion.getByTestId('comment-thread')).toContainText('Peek içinden not');
  await expect(discussion.getByTestId('page-discussion-add')).toBeVisible();
  const below = await peek.evaluate((el) => {
    const props = el.querySelector('[data-testid="row-properties"]')!.getBoundingClientRect().bottom;
    return el.querySelector('[data-testid="page-discussion"]')!.getBoundingClientRect().top >= props;
  });
  expect(below).toBe(true);
  // The button opens the row's panel beside the peek.
  await expect(peek.getByTestId('peek-comments')).toContainText('3');
  await peek.getByTestId('peek-comments').click();
  await expect(peek.getByTestId('comments-panel')).toBeVisible();
  await expect(peek.getByTestId('comments-panel').getByTestId('comments-panel-thread')).toHaveCount(3);
  // The panel stays inside the window, left of the peek (review round 1: a wide peek gives way).
  const panelBox = (await peek.getByTestId('comments-panel').boundingBox())!;
  expect(panelBox.x).toBeGreaterThanOrEqual(0);
  // An address naming a row's thread (the Inbox's link): the peek opens with it selected.
  const t = await apiIn<Wire>(owner, 'POST', `/api/pages/${row}/threads`, { initialComment: { body: body('Satır hakkında bir soru') }, metadata: { anchor: 'page' } });
  await owner.goto(`/p/${db}?peek=${row}&thread=${t.id}`);
  const again = owner.getByTestId('peek');
  await expect(again.getByTestId('comments-panel')).toBeVisible({ timeout: 15_000 });
  const item = again.locator(`[data-testid="comments-panel-thread"][data-thread-id="${t.id}"]`);
  await expect(item).toHaveAttribute('data-selected', 'true');
  await expect(item).toContainText('Satır hakkında bir soru');
  await expect(again.getByTestId('page-discussion')).toContainText('Satır hakkında bir soru');
});

test("Sayfa tartışmaları: Kapalı set in one browser hides the discussion in the other browser's open editor without a reload", async () => {
  await open(owner, `/p/${main}`);
  await open(member, `/p/${main}`);
  await expect(member.getByTestId('page-discussion')).toBeVisible();
  await customize(owner, 'comments-top', 'off');
  await expect(member.getByTestId('page-discussion')).toHaveCount(0, { timeout: 5_000 });
  await customize(owner, 'comments-top', 'show');
  await expect(member.getByTestId('page-discussion')).toBeVisible({ timeout: 5_000 });
});

test('a viewer reads every thread in the panel and gets no way to write; a guest with comment starts a discussion', async ({ browser }) => {
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  const closed = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Okuma ${Date.now().toString(36)}`, access: 'closed' })).teamspace.id;
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: closed }, title: 'Okunacak yorumlar' })).page.id;
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown: 'Okuyucunun satırı.' });
  await apiIn(owner, 'POST', `/api/pages/${id}/threads`, { initialComment: { body: body('Okuyucu da görsün') }, metadata: { anchor: 'page' } });
  const made = await apiIn<{ page: { id: string }; database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'POST', '/api/databases', {
    parent: { kind: 'teamspace', id: closed },
    title: 'Okunacak tablo',
    properties: [
      { name: 'Durum', type: 'select', config: { options: [{ id: 'x', name: 'Açık iş', color: 'blue' }] } },
      { name: 'Öncelik', type: 'select', config: { options: [{ id: 'y', name: 'Yüksek', color: 'red' }] } },
    ],
  });
  const props = made.database.schema.properties;
  const viewDurum = props.find((p) => p.name === 'Durum')!.id;
  const viewOncelik = props.find((p) => p.name === 'Öncelik')!.id;
  const viewRow = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${made.page.id}/rows`, { rows: [{ title: 'Okunacak satır', values: { [viewDurum]: 'x', [viewOncelik]: 'y' } }] })).rows[0]!.id;
  await apiIn(owner, 'POST', `/api/pages/${viewRow}/threads`, { initialComment: { body: body('Durum notu') }, metadata: { anchor: 'property', property: viewDurum } });
  for (const p of [id, made.page.id]) await apiIn(owner, 'PUT', `/api/pages/${p}/share`, { principal: `u:${memberId}`, level: 'view' });

  // The viewer: threads in the discussion and the panel, nothing to write with.
  await open(member, `/p/${id}`);
  await expect(member.getByTestId('page-discussion').getByTestId('comment-thread')).toContainText('Okuyucu da görsün');
  await expect(member.getByTestId('page-discussion-add')).toHaveCount(0);
  await member.getByTestId('page-title').hover();
  await expect(member.getByTestId('page-comment-add')).toHaveCount(0);
  await expect(commentsButton(member)).toContainText('1');
  await commentsButton(member).click();
  await expect(panelThreads(member)).toHaveCount(1);
  // Tab reaches the thread card, which selects it (the keyboard way in for a reader).
  await panelThreads(member).locator('.bn-thread').focus();
  await expect(panelThreads(member)).toHaveAttribute('data-selected', 'true');
  await expect(member.locator('.bn-thread-composer')).toHaveCount(0);
  await commentsButton(member).click();
  // The viewer's row: the count on Durum opens its thread with no composer; Öncelik (no thread) offers nothing.
  await open(member, `/p/${viewRow}`);
  const durumButton = member.locator(`.row-prop[data-property="${viewDurum}"]`).getByTestId('property-comment-button');
  await expect(durumButton).toHaveText('1');
  await durumButton.click();
  const popover = member.getByTestId('property-comment-popover');
  await expect(popover.getByTestId('comment-thread')).toContainText('Durum notu');
  await expect(popover.getByTestId('property-comment-composer')).toHaveCount(0);
  await expect(popover.getByTestId('property-comment-new')).toHaveCount(0);
  await expect(popover.locator('.bn-thread-composer')).toHaveCount(0);
  await member.keyboard.press('Escape');
  const oncelik = member.locator(`.row-prop[data-property="${viewOncelik}"]`);
  await oncelik.hover();
  await expect(oncelik.getByTestId('property-comment-button')).toHaveCount(0);

  // A guest with `comment` on the page: the title's "Yorum ekle" starts a discussion.
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: GUEST.email, level: 'comment' });
  const ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const guest = await ctx.newPage();
  watch(guest, 'guest');
  await recordCloses(guest);
  try {
    await signInViaUi(guest, GUEST);
    await open(guest, `/p/${id}`);
    await expect(guest.getByTestId('page-discussion').getByTestId('comment-thread')).toContainText('Okuyucu da görsün');
    await guest.getByTestId('page-discussion-add').click();
    await guest.getByTestId('page-discussion-composer').locator('[contenteditable="true"]').click();
    await guest.keyboard.type('Misafirin notu');
    await guest.keyboard.press('Enter');
    await expect(guest.getByTestId('page-discussion').getByTestId('comment-thread')).toHaveCount(2);
    await expect(commentsButton(guest)).toContainText('2');
    expect(await closes(guest)).not.toContain(4400);
  } finally {
    await ctx.close();
  }
});
