import { EDITOR_SCHEMA_VERSION, writeBlocks, type Block } from '@ernation/shared';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import * as Y from 'yjs';
import { apiIn, createWatch, MEMBER, OWNER, roomState, signInViaUi, uploadIn } from './helpers';

// Plan 6 Task 4: comments in the editor, in two browsers (owner and member; a guest joins for
// the author's name). Text comments from the selection toolbar's "Yorum" and ⌘⇧M (only inside
// one block), replies, 👍 reactions, resolve and re-open, "@" mentions and an attached image;
// block comments on an image and a sub-page block (a badge with the count); a commenter who
// comments but cannot type, a viewer who only reads; text reactions ("Tepki ekle"); a deleted
// sentence leaves its thread. Every thread write goes over REST: no browser ever writes the room's
// `threads` map, so the room never closes a socket with 4400 (recorded in every browser), also
// after an offline spell.

const GUEST = { email: 'misafir@ernation.test', name: 'Misafir Kişi', password: 'e2e-sifre-misafir-1' };

const { watch, errors, unexpected } = createWatch([
  /^(owner|member|guest) 401 GET \/auth\/me$/,
  // The peek test reads a thread it deleted, on purpose.
  /^owner 404 GET \/api\/pages\/[0-9a-f-]+\/threads\/[0-9a-f-]+$/,
]);
/** The browser's own lines while the member is offline on purpose (the last test), as editor.spec.ts allows them. */
const offlineNoise = /WebSocket connection to .* failed|ERR_INTERNET_DISCONNECTED/;

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
let closedTs = '';
let memberId = '';

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const toolbar = (page: Page) => page.locator('.ern-toolbar');
/** Commented text that is drawn as such (open threads; resolved and orphaned ones are not). */
const marked = (page: Page, text: string) => bodyOf(page).locator('.bn-thread-mark:not([data-orphan="true"])', { hasText: text });
/** The composer of a new text comment (BlockNote's floating composer). */
const composer = (page: Page) => page.getByTestId('comment-composer');
const floatingThread = (page: Page) => page.getByTestId('comment-thread').first();
const blockOf = (page: Page, text: string) =>
  bodyOf(page).locator('.bn-block-outer', { has: page.locator(`> .bn-block > .bn-block-content:has-text("${text}"), > .bn-block > .react-renderer > .bn-block-content:has-text("${text}")`) });

/**
 * Records the close code of every WebSocket of the page (the room closes a socket that writes
 * threads with 4400) and counts the document updates the page sends (y-protocols: a sync message,
 * 0, of kind update, 2), to see that a thread change makes no editor write the body (I4).
 */
async function recordCloses(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __wsCloses: number[]; __wsUpdates: number };
    w.__wsCloses = [];
    w.__wsUpdates = 0;
    const Base = window.WebSocket;
    class Recording extends Base {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        super.addEventListener('close', (e) => w.__wsCloses.push((e as CloseEvent).code));
      }
      override send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
        if (bytes && bytes[0] === 0 && bytes[1] === 2) w.__wsUpdates++;
        super.send(data);
      }
    }
    window.WebSocket = Recording as typeof WebSocket;
  });
}
const closes = (page: Page) => page.evaluate(() => (window as unknown as { __wsCloses?: number[] }).__wsCloses ?? []);
const bodyUpdates = (page: Page) => page.evaluate(() => (window as unknown as { __wsUpdates?: number }).__wsUpdates ?? 0);
const live = (page: Page) => page.getByTestId('comment-live');

async function newPage(title: string, parent = ts): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: parent }, title })).page.id;
}
async function write(id: string, markdown: string) {
  await apiIn(owner, 'PUT', `/api/pages/${id}/content`, { mode: 'replace', markdown });
}
async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}
type Wire = { id: string; resolved: boolean; metadata: Record<string, unknown>; comments: { id: string; userId: string; createdAt: string; body?: unknown; reactions: { emoji: string; userIds: string[] }[]; metadata: { author: { name: string } } }[]; quote?: string };
/** A thread as the server keeps it (GET /api/pages/:id/threads/:t). */
const threadOf = (page: Page, pageId: string, threadId: string) => apiIn<{ thread: Wire }>(page, 'GET', `/api/pages/${pageId}/threads/${threadId}`).then((r) => r.thread);
/** The thread whose commented text holds `text` (another person's cursor inside the text splits its marks). */
const threadIdOf = (page: Page, text: string) =>
  bodyOf(page).evaluate((root, want) => {
    const texts = new Map<string, string>();
    for (const el of root.querySelectorAll<HTMLElement>('.bn-thread-mark')) {
      const copy = el.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('.bn-collaboration-cursor__base').forEach((c) => c.remove());
      const id = el.dataset.bnThreadId!;
      texts.set(id, (texts.get(id) ?? '') + copy.textContent!.replace(/\u2060/g, ''));
    }
    const hit = [...texts].find(([, t]) => t.includes(want));
    if (!hit) throw new Error(`no thread on "${want}"`);
    return hit[0];
  }, text);

/** Selects `word` in the block showing `block` (a DOM range the editor reads, as a mouse selection would). */
async function selectWord(page: Page, block: string, word: string) {
  const line = blockOf(page, block).locator('.bn-inline-content').first();
  await line.click();
  await selectRange(page, [block, word], [block, word]);
}
/** Selects from `from[1]` in block `from[0]` to the end of `to[1]` in block `to[0]`. */
async function selectRange(page: Page, from: [string, string], to: [string, string]) {
  const want = await bodyOf(page).evaluate((root, { from, to }) => {
    const find = (block: string, word: string) => {
      const content = [...root.querySelectorAll('.bn-block-content')].find((el) => el.textContent?.includes(block))!;
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent!.indexOf(word);
        if (i >= 0) return { node: n, i };
      }
      throw new Error(`no "${word}"`);
    };
    const a = find(from[0], from[1]);
    const b = find(to[0], to[1]);
    const r = document.createRange();
    r.setStart(a.node, a.i);
    r.setEnd(b.node, b.i + to[1].length);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r);
    return sel.toString();
  }, { from, to });
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe(want);
}

/** Types a comment into the open composer and sends it with Enter. */
async function sendComment(page: Page, text: string) {
  const box = composer(page).locator('[contenteditable="true"]');
  await expect(box).toBeVisible();
  await box.click();
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
  await expect(composer(page)).toHaveCount(0);
}

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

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
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Yorum Ekibi ${Date.now().toString(36)}`, access: 'open' })).teamspace.id;
  closedTs = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: `Kapalı Yorum ${Date.now().toString(36)}`, access: 'closed' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  for (const page of [owner, member]) expect(await closes(page), 'no socket closed with 4400').not.toContain(4400);
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors.filter((e) => !offlineNoise.test(e))).toEqual([]);
  expect(unexpected()).toEqual([]);
});

let main = '';
let first = '';

test('select a word, "Yorum", type and send: the word is highlighted in both browsers within 2 s', async () => {
  main = await newPage('Yorumlu notlar');
  await write(main, ['Toplantı notları burada duruyor.', 'İkinci satır başka bir blokta.', 'Silinecek cümle burada.'].join('\n\n'));
  await open(owner, main);
  await open(member, main);
  await selectWord(owner, 'Toplantı notları', 'notları');
  await toolbar(owner).getByRole('button', { name: 'Yorum', exact: true }).click();
  await sendComment(owner, 'Bu kısmı netleştirelim');
  await expect(marked(owner, 'notları')).toBeVisible({ timeout: 2_000 });
  await expect(marked(member, 'notları')).toBeVisible({ timeout: 2_000 });
  first = await threadIdOf(owner, 'notları');
  const t = await threadOf(owner, main, first);
  expect(t.quote).toBe('notları');
  expect(t.comments[0]!.metadata.author.name).toBe(OWNER.name);
  expect(JSON.stringify(t.comments[0]!.body)).toContain('Bu kısmı netleştirelim');
});

test('⌘⇧M on a selection opens the composer', async () => {
  const mac = await owner.evaluate(() => /mac/i.test(navigator.platform));
  await selectWord(owner, 'İkinci satır', 'satır');
  await owner.keyboard.press(`${mac ? 'Meta' : 'Control'}+Shift+KeyM`);
  await expect(composer(owner).locator('[contenteditable="true"]')).toBeVisible();
  await owner.keyboard.press('Escape');
  await expect(composer(owner)).toHaveCount(0);
});

test('the block menu\'s "Yorum" on a text block selects its text and opens the composer', async () => {
  const line = blockOf(owner, 'İkinci satır');
  await line.locator('.bn-block-content').first().hover();
  await owner.locator('.bn-side-menu .ern-side-handle').click();
  await owner.getByRole('dialog', { name: 'Blok menüsü' }).getByRole('menuitem', { name: 'Yorum' }).click();
  await expect(composer(owner).locator('[contenteditable="true"]')).toBeVisible();
  await expect.poll(() => owner.evaluate(() => getSelection()?.toString())).toBe('İkinci satır başka bir blokta.');
  await owner.keyboard.press('Escape');
  await expect(composer(owner)).toHaveCount(0);
});

test('"Yorum" is hidden for a selection across two blocks', async () => {
  await selectWord(owner, 'İkinci satır', 'İkinci');
  await expect(toolbar(owner).getByRole('button', { name: 'Yorum', exact: true })).toBeVisible();
  await selectRange(owner, ['Toplantı notları', 'burada'], ['İkinci satır', 'satır']);
  await expect(toolbar(owner)).toBeVisible();
  await expect(toolbar(owner).getByRole('button', { name: 'Kalın', exact: true })).toBeVisible();
  await expect(toolbar(owner).getByRole('button', { name: 'Yorum', exact: true })).toHaveCount(0);
  await expect(toolbar(owner).getByRole('button', { name: 'Tepki ekle', exact: true })).toHaveCount(0);
  // ⌘⇧M across blocks does nothing.
  const mac = await owner.evaluate(() => /mac/i.test(navigator.platform));
  await owner.keyboard.press(`${mac ? 'Meta' : 'Control'}+Shift+KeyM`);
  await owner.waitForTimeout(300);
  await expect(composer(owner)).toHaveCount(0);
});

test('reply, react 👍, resolve; re-open from the thread menu', async () => {
  // The member opens the owner's thread from the highlighted text and replies.
  await marked(member, 'notları').click();
  const thread = floatingThread(member);
  await expect(thread).toContainText('Bu kısmı netleştirelim');
  await expect(thread).toContainText(OWNER.name);
  await thread.locator('.bn-thread-composer [contenteditable="true"]').click();
  await member.keyboard.type('Tamam, yarın bakarım');
  await member.keyboard.press('Enter');
  await expect(thread).toContainText('Tamam, yarın bakarım');
  await expect.poll(async () => (await threadOf(owner, main, first)).comments.length).toBe(2);
  // Each comment shows its time of day next to its date ("7 Ara 14:05").
  const sent = (await threadOf(owner, main, first)).comments[1]!.createdAt;
  const hhmm = new Intl.DateTimeFormat('tr', { hour: 'numeric', minute: '2-digit' }).format(new Date(sent));
  await expect(thread.locator('.bn-thread-comment', { hasText: 'Tamam, yarın bakarım' })).toContainText(hhmm);
  // 👍 on the owner's comment (BlockNote's reaction picker).
  const ownerComment = thread.locator('.bn-thread-comment', { hasText: 'Bu kısmı netleştirelim' });
  await ownerComment.hover();
  // Its tooltip is readable: light text on the dark tooltip, not the comment's text colour.
  await ownerComment.getByRole('button', { name: 'Tepki ekle' }).first().hover();
  const tip = member.locator('[role="tooltip"]', { hasText: 'Tepki ekle' });
  await expect(tip).toBeVisible();
  const [tipText, tipBg] = await tip.evaluate((t) => [getComputedStyle(t.querySelector('p')!).color, getComputedStyle(t.querySelector('.bn-tooltip')!).backgroundColor]);
  expect(tipText, 'tooltip text colour').not.toBe(tipBg);
  await ownerComment.getByRole('button', { name: 'Tepki ekle' }).first().click();
  const picker = member.locator('.bn-emoji-picker-popover');
  await expect(picker).toBeVisible();
  await picker.getByRole('searchbox').fill('beğen');
  await picker.locator('[frimousse-emoji], [data-frimousse-emoji], button', { hasText: '👍' }).first().click();
  await expect(ownerComment.locator('.bn-comment-reaction', { hasText: '👍' })).toContainText('1');
  await expect.poll(async () => (await threadOf(owner, main, first)).comments[0]!.reactions.map((r) => r.emoji.replace('\uFE0F', ''))).toEqual(['👍']);
  // Resolve: the text is no longer drawn as commented, and the thread stays open, resolved. The
  // room orphans the mark itself (I4): the owner's editor, which did nothing, sends no body update.
  const before = await bodyUpdates(owner);
  await ownerComment.hover();
  await ownerComment.getByRole('button', { name: 'Çöz' }).click();
  await expect(marked(member, 'notları')).toHaveCount(0);
  await expect(marked(owner, 'notları')).toHaveCount(0);
  await expect(live(member)).toContainText(`${MEMBER.name} çözdü`);
  const resolved = member.locator(`[data-testid="comment-thread"][data-thread-id="${first}"]`);
  await expect(resolved).toHaveAttribute('data-resolved', 'true');
  await expect(resolved).toContainText(`${MEMBER.name} çözdü`);
  expect((await threadOf(owner, main, first)).resolved).toBe(true);
  // Re-open from the thread menu.
  await resolved.getByRole('button', { name: 'Dizi işlemleri' }).click();
  await member.getByRole('menuitem', { name: 'Yeniden aç' }).click();
  await expect(marked(member, 'notları')).toBeVisible();
  await expect(marked(owner, 'notları')).toBeVisible();
  expect((await threadOf(owner, main, first)).resolved).toBe(false);
  await owner.waitForTimeout(1_000);
  expect(await bodyUpdates(owner), 'the owner wrote nothing for the resolve and the re-open').toBe(before);
  await member.keyboard.press('Escape');
});

test('deleting a reply asks in the app\'s window; focus stays in the thread and the deletion is announced', async () => {
  // By its thread (the member's cursor may sit inside the word and split it).
  await bodyOf(owner).locator(`.bn-thread-mark[data-bn-thread-id="${first}"]`).first().click();
  const thread = floatingThread(owner);
  const reply = thread.locator('.bn-thread-comment', { hasText: 'Tamam, yarın bakarım' });
  const remove = async () => {
    // The actions show on hover: a fresh pointer entry (the confirm window took the pointer last time).
    await thread.locator('.bn-thread-comment').first().hover();
    await reply.hover();
    await reply.getByRole('button', { name: 'Diğer işlemler' }).click();
    await owner.getByRole('menuitem', { name: 'Sil', exact: true }).click();
  };
  await remove();
  const confirm = owner.getByRole('dialog', { name: 'Bu yorum silinsin mi?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(reply).toBeVisible();
  await remove();
  await confirm.getByRole('button', { name: 'Sil', exact: true }).click();
  await expect(reply).toHaveCount(0);
  await expect(live(owner)).toContainText('Yorum silindi');
  await expect.poll(() => thread.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  expect((await threadOf(owner, main, first)).comments.map((c) => c.id)).toHaveLength(1);
  await owner.keyboard.press('Escape');
});

test('@ in a comment lists people; the sent comment shows the mention chip', async () => {
  await selectWord(owner, 'İkinci satır', 'blokta');
  await toolbar(owner).getByRole('button', { name: 'Yorum', exact: true }).click();
  const box = composer(owner).locator('[contenteditable="true"]');
  await box.click();
  await owner.keyboard.type('Soru: @Üye');
  const menu = owner.getByTestId('suggestion-menu');
  await expect(menu.getByRole('option', { name: MEMBER.name, exact: true })).toBeVisible();
  // People and pages only in a comment: no dates.
  await expect(menu.getByRole('option', { name: 'Bugün' })).toHaveCount(0);
  // Tab picks the highlighted person, as Enter does (focus stays in the box).
  await expect(menu.getByRole('option', { name: MEMBER.name, exact: true })).toHaveAttribute('aria-selected', 'true');
  await owner.keyboard.press('Tab');
  await expect(box.getByTestId('mention')).toContainText(MEMBER.name);
  await expect(box).toBeFocused();
  await owner.keyboard.type('bakar mısın?');
  await owner.keyboard.press('Enter');
  await expect(composer(owner)).toHaveCount(0);
  await expect(marked(owner, 'blokta')).toBeVisible();
  // The member opens it: the mention chip shows their name.
  await marked(member, 'blokta').click();
  const thread = floatingThread(member);
  await expect(thread.getByTestId('mention')).toContainText(MEMBER.name);
  const t = await threadOf(owner, main, await threadIdOf(owner, 'blokta'));
  expect(JSON.stringify(t.comments[0]!.body)).toContain(memberId);
  await member.keyboard.press('Escape');
});

test('an image attached to a comment loads', async () => {
  await marked(owner, 'blokta').click();
  const thread = floatingThread(owner);
  await expect(thread).toContainText('bakar mısın?');
  await thread.locator('.bn-thread-composer [contenteditable="true"]').click();
  await owner.keyboard.type('Ekran görüntüsü:');
  await thread.locator('.bn-thread-composer').getByTestId('comment-attach-input').setInputFiles({ name: 'ekran.png', mimeType: 'image/png', buffer: PNG });
  await expect(thread.locator('.bn-thread-composer img')).toBeVisible();
  await thread.locator('.bn-thread-composer [contenteditable="true"]').first().click();
  await owner.keyboard.press('ControlOrMeta+Enter');
  // The reply shows the image, and its address loads (an upload of this page, for=comment).
  const img = thread.locator('.bn-thread-comments img');
  await expect(img).toBeVisible();
  const src = (await img.getAttribute('src'))!;
  expect(src).toMatch(new RegExp(`^/api/files/${main}/`));
  expect(await img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  // The member's browser loads it too.
  await marked(member, 'blokta').click();
  const theirs = floatingThread(member).locator('.bn-thread-comments img');
  await expect(theirs).toBeVisible();
  await expect.poll(() => theirs.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
  await owner.keyboard.press('Escape');
  await member.keyboard.press('Escape');
});

let media = '';

test('"Yorum" on an image block adds a badge with 1; the badge opens the thread', async () => {
  media = await newPage('Görselli sayfa');
  const url = await owner.evaluate(
    async ({ id, b64 }) => {
      const body = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const res = await fetch(`/api/files?page=${id}&name=g%C3%B6l.png`, { method: 'POST', headers: { 'content-type': 'image/png' }, body });
      return ((await res.json()) as { file: { url: string } }).file.url;
    },
    { id: media, b64: PNG.toString('base64') },
  );
  await write(media, ['Göl fotoğrafı:', `<image src="${url}" name="göl.png" width="240"/>`, 'Alt sayfa:'].join('\n\n'));
  await open(owner, media);
  await open(member, media);
  // The image's toolbar: select the block, then "Yorum".
  const image = bodyOf(owner).locator('.bn-block-content[data-content-type="image"]');
  await image.click();
  await toolbar(owner).getByRole('button', { name: 'Yorum', exact: true }).click();
  const popover = owner.getByTestId('block-comment-popover');
  await expect(popover).toBeVisible();
  await popover.getByTestId('block-comment-composer').locator('[contenteditable="true"]').click();
  await owner.keyboard.type('Bu fotoğraf kapakta olsun');
  await owner.keyboard.press('Enter');
  const badge = (page: Page) => page.getByTestId('block-comment-badge');
  await expect(badge(owner)).toHaveText('1');
  await expect(badge(member)).toHaveText('1', { timeout: 2_000 });
  await owner.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  // The badge opens the thread (the other browser too).
  await badge(member).click();
  const theirs = member.getByTestId('block-comment-popover');
  await expect(theirs.getByTestId('comment-thread')).toContainText('Bu fotoğraf kapakta olsun');
  await member.keyboard.press('Escape');
});

test('"Yorum" on a sub-page block makes a block thread', async () => {
  const child = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'page', id: media }, title: 'Gezi planı' })).page.id;
  const block = bodyOf(owner).locator('.bn-block-content[data-content-type="subpage"]');
  await expect(block).toContainText('Gezi planı', { timeout: 10_000 });
  // The block menu of the sub-page block: "Yorum".
  await block.hover();
  await owner.locator('.bn-side-menu .ern-side-handle').click();
  const menu = owner.getByRole('dialog', { name: 'Blok menüsü' });
  await menu.getByRole('menuitem', { name: 'Yorum' }).click();
  const popover = owner.getByTestId('block-comment-popover');
  await popover.getByTestId('block-comment-composer').locator('[contenteditable="true"]').click();
  await owner.keyboard.type('Plan hazır mı?');
  await owner.keyboard.press('Enter');
  const blockId = await block.evaluate((el) => el.closest('.bn-block')!.getAttribute('data-id')!);
  const badge = owner.locator(`[data-testid="block-comment-badge"][data-block-id="${blockId}"]`);
  await expect(badge).toHaveText('1');
  await owner.keyboard.press('Escape');
  await badge.click();
  const t = owner.getByTestId('block-comment-popover').getByTestId('comment-thread');
  const threadId = (await t.getAttribute('data-thread-id'))!;
  expect((await threadOf(owner, media, threadId)).metadata).toEqual({ anchor: 'block', block: blockId });
  expect(child).toBeTruthy();
  await owner.keyboard.press('Escape');
});

test("a guest sees the owner's name on the owner's comment", async ({ browser }) => {
  const id = await newPage('Misafir yorumu', closedTs);
  await write(id, 'Misafirin okuyacağı satır.');
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: GUEST.email, level: 'comment' });
  await open(owner, id);
  await selectWord(owner, 'Misafirin okuyacağı', 'okuyacağı');
  await toolbar(owner).getByRole('button', { name: 'Yorum', exact: true }).click();
  await sendComment(owner, 'Misafir için not');
  await expect(marked(owner, 'okuyacağı')).toBeVisible();
  const ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  const guest = await ctx.newPage();
  watch(guest, 'guest');
  await recordCloses(guest);
  try {
    await signInViaUi(guest, GUEST);
    await open(guest, id);
    await marked(guest, 'okuyacağı').click();
    const thread = floatingThread(guest);
    await expect(thread).toContainText('Misafir için not');
    await expect(thread).toContainText(OWNER.name);
    expect(await closes(guest)).not.toContain(4400);
  } finally {
    await ctx.close();
  }
});

let commentPage = '';

test('a commenter (comment level) comments but cannot type in the page', async () => {
  commentPage = await newPage('Yorum izni', closedTs);
  const picture = await uploadIn(owner, commentPage, 'kroki.png', 'image/png', PNG);
  await write(commentPage, ['Yorumcunun satırı burada.', 'Diğer satır.', `<image src="${picture}" name="kroki.png" width="200"/>`].join('\n\n'));
  await apiIn(owner, 'PUT', `/api/pages/${commentPage}/share`, { principal: `u:${memberId}`, level: 'comment' });
  await open(member, commentPage);
  await expect(bodyOf(member)).toHaveAttribute('contenteditable', 'false');
  await selectWord(member, 'Yorumcunun satırı', 'satırı');
  // A toolbar with the comment buttons only.
  await expect(toolbar(member).getByRole('button', { name: 'Yorum', exact: true })).toBeVisible();
  await expect(toolbar(member).getByRole('button', { name: 'Kalın', exact: true })).toHaveCount(0);
  await toolbar(member).getByRole('button', { name: 'Yorum', exact: true }).click();
  await sendComment(member, 'Yorumcu olarak yazdım');
  await expect(marked(member, 'satırı')).toBeVisible();
  await open(owner, commentPage);
  await expect(marked(owner, 'satırı')).toBeVisible();
  // Typing changes nothing in the page.
  await blockOf(member, 'Diğer satır').locator('.bn-inline-content').click();
  await member.keyboard.type('yazı');
  await expect(bodyOf(owner)).not.toContainText('yazı');
  await expect(bodyOf(member)).not.toContainText('yazı');
});

test('a commenter comments on an image block with the keyboard alone (badge 1); a text block offers "Yorum" on hover', async () => {
  await open(member, commentPage);
  // Hovering a text block shows its "Yorum" (no block menu on a page the reader cannot edit).
  await blockOf(member, 'Diğer satır').locator('.bn-block-content').hover();
  await expect(member.getByRole('button', { name: 'Yorum: Metin', exact: true })).toBeVisible();
  // Keyboard only from the text on: Tab reaches the image's "Yorum", which opens the composer.
  await blockOf(member, 'Diğer satır').locator('.bn-inline-content').click();
  await member.mouse.move(2, 2);
  const button = member.getByRole('button', { name: 'Yorum: Görsel', exact: true });
  for (let i = 0; i < 40 && !(await button.evaluate((el) => el === document.activeElement)); i++) await member.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await expect(button).toBeVisible();
  await member.keyboard.press('Enter');
  const popover = member.getByTestId('block-comment-popover');
  await expect(popover.getByTestId('block-comment-composer').locator('[contenteditable="true"]')).toBeFocused();
  await member.keyboard.type('Krokideki ölçü yanlış');
  await member.keyboard.press('Enter');
  // Posted: the badge says 1, focus stays in the popover (the new thread's reply box), and it is announced.
  const badge = member.getByTestId('block-comment-badge');
  await expect(badge).toHaveText('1');
  await expect(badge).toHaveAccessibleName('1 yorum: Görsel');
  await expect(popover.getByTestId('comment-thread')).toContainText('Krokideki ölçü yanlış');
  await expect.poll(() => popover.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await expect(live(member)).toContainText('Yorum gönderildi');
  await member.keyboard.press('Escape');
  await expect(owner.getByTestId('block-comment-badge')).toHaveText('1');
});

test('a viewer sees threads and no composer or "Yorum" button', async () => {
  await apiIn(owner, 'PUT', `/api/pages/${commentPage}/share`, { principal: `u:${memberId}`, level: 'view' });
  await open(member, commentPage);
  await expect(marked(member, 'satırı')).toBeVisible();
  await selectWord(member, 'Diğer satır', 'Diğer');
  await member.waitForTimeout(300);
  await expect(member.getByRole('button', { name: 'Yorum', exact: true })).toHaveCount(0);
  await expect(member.getByRole('button', { name: 'Tepki ekle', exact: true })).toHaveCount(0);
  // The thread opens to read, with no reply box and no actions.
  await marked(member, 'satırı').click();
  const thread = floatingThread(member);
  await expect(thread).toContainText('Yorumcu olarak yazdım');
  await expect(thread.locator('.bn-thread-composer')).toHaveCount(0);
  await expect(thread.locator('[contenteditable="true"]')).toHaveCount(0);
  // No block menu for a reader (BlockNote shows no handle on a page it cannot edit), so no "Yorum" there either.
  await member.keyboard.press('Escape');
  await blockOf(member, 'Diğer satır').locator('.bn-block-content').hover();
  await member.waitForTimeout(300);
  await expect(member.locator('.bn-side-menu .ern-side-handle')).toHaveCount(0);
  await expect(member.getByRole('button', { name: 'Yorum', exact: true })).toHaveCount(0);
});

test('a word in a table cell takes a text comment, anchored to the table (F42)', async () => {
  const id = await newPage('Tablolu sayfa');
  await write(id, ['Bütçe tablosu:', '| Kalem | Tutar |', '| --- | --- |', '| Kira gideri | 1200 |'].join('\n'));
  await open(owner, id);
  await open(member, id);
  const cell = bodyOf(owner).locator('.bn-block-content[data-content-type="table"] td, .bn-block-content[data-content-type="table"] th', { hasText: 'Kira gideri' }).first();
  await cell.click();
  await cell.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = n.textContent!.indexOf('gideri');
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + 'gideri'.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      return;
    }
  });
  await expect.poll(() => owner.evaluate(() => getSelection()?.toString())).toBe('gideri');
  await toolbar(owner).getByRole('button', { name: 'Yorum', exact: true }).click();
  await sendComment(owner, 'Kira artacak');
  await expect(marked(owner, 'gideri')).toBeVisible();
  await expect(marked(member, 'gideri')).toBeVisible({ timeout: 2_000 });
  const t = await threadOf(owner, id, await threadIdOf(owner, 'gideri'));
  expect(t.quote).toBe('gideri');
});

test('"Tepki ekle" on a selection shows a 👍 chip; the other browser\'s click makes it 2', async () => {
  await open(owner, main);
  await open(member, main);
  await selectWord(owner, 'Toplantı notları', 'duruyor');
  await toolbar(owner).getByRole('button', { name: 'Tepki ekle', exact: true }).click();
  const picker = owner.getByRole('dialog', { name: 'Tepki ekle' });
  await expect(picker).toBeVisible();
  await picker.getByRole('searchbox').fill('beğen');
  await picker.locator('.emoji-cell', { hasText: '👍' }).first().click();
  const chip = (page: Page) => page.getByTestId('reaction-chip');
  await expect(chip(owner)).toHaveAccessibleName(/👍.*1/);
  await expect(chip(owner)).toHaveAttribute('aria-pressed', 'true');
  await expect(chip(member)).toHaveAccessibleName(/👍.*1/, { timeout: 2_000 });
  await expect(chip(member)).toHaveAttribute('aria-pressed', 'false');
  // No highlight for a text reaction.
  await expect(marked(owner, 'duruyor')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await chip(member).click();
  await expect(chip(member)).toHaveAccessibleName(/👍.*2/);
  await expect(chip(owner)).toHaveAccessibleName(/👍.*2/);
  await expect(chip(member)).toHaveAttribute('aria-pressed', 'true');
  // A second click takes the member's reaction back.
  await chip(member).click();
  await expect(chip(owner)).toHaveAccessibleName(/👍.*1/);
});

test('deleting the commented sentence removes the highlight and keeps the thread', async () => {
  await selectWord(owner, 'Silinecek cümle', 'cümle');
  await toolbar(owner).getByRole('button', { name: 'Yorum', exact: true }).click();
  await sendComment(owner, 'Bu cümle gidecek');
  await expect(marked(member, 'cümle')).toBeVisible();
  const id = await threadIdOf(owner, 'cümle');
  // The whole sentence goes.
  await selectRange(owner, ['Silinecek cümle', 'Silinecek'], ['Silinecek cümle', 'burada.']);
  await owner.keyboard.press('Backspace');
  await expect(bodyOf(owner)).not.toContainText('Silinecek');
  await expect(bodyOf(member)).not.toContainText('Silinecek');
  await expect(bodyOf(member).locator(`.bn-thread-mark[data-bn-thread-id="${id}"]`)).toHaveCount(0);
  const t = await threadOf(owner, main, id);
  expect(t.comments[0]!.metadata.author.name).toBe(OWNER.name);
  expect(t.quote).toBe('cümle');
});

test('with a row peeked over the page (two editors), deleting asks in one window and is announced once (N1)', async () => {
  const id = await newPage('Gözatmalı sayfa');
  await write(id, ['Gözat satırı burada.'].join('\n\n'));
  const db = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Gözatılan tablo', properties: [] })).page.id;
  const [row] = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/rows`, { rows: [{ title: 'Gözatılan satır' }] })).rows;
  await apiIn(owner, 'PUT', `/api/pages/${row!.id}/content`, { mode: 'replace', markdown: 'Satırın gövdesi.' });
  const blocks = JSON.parse((await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content?format=json`)).content) as { id: string }[];
  const t = await apiIn<{ id: string }>(owner, 'POST', `/api/pages/${id}/threads`, {
    initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Silinecek dizi', styles: {} }] }] },
    metadata: { anchor: 'block', block: blocks[0]!.id },
  });
  await owner.goto(`/p/${id}?peek=${row!.id}`);
  await expect(owner.getByTestId('peek')).toBeVisible({ timeout: 15_000 });
  await expect(owner.getByTestId('page-editor')).toHaveCount(2, { timeout: 15_000 });
  for (const ed of await owner.getByTestId('page-editor').all()) await expect(ed).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  // The side peek covers the page's right margin: the badge is reached with the keyboard.
  await owner.getByTestId('block-comment-badge').focus();
  await owner.keyboard.press('Enter');
  const thread = owner.getByTestId('block-comment-popover').getByTestId('comment-thread');
  await expect(thread).toContainText('Silinecek dizi');
  await thread.getByRole('button', { name: 'Dizi işlemleri' }).click();
  await owner.getByRole('menuitem', { name: 'Diziyi sil' }).click();
  // One window, not one per editor.
  await expect(owner.getByRole('dialog', { name: 'Bu yorum dizisi silinsin mi?' })).toHaveCount(1);
  await owner.getByRole('dialog', { name: 'Bu yorum dizisi silinsin mi?' }).getByRole('button', { name: 'Sil', exact: true }).click();
  await expect(owner.getByRole('dialog', { name: 'Bu yorum dizisi silinsin mi?' })).toHaveCount(0);
  await expect(owner.getByTestId('block-comment-badge')).toHaveCount(0);
  // One live region, saying it once.
  await expect(live(owner)).toHaveCount(1);
  await expect(live(owner)).toHaveText('Yorum dizisi silindi');
  await expect(owner.getByText('Yorum dizisi silindi', { exact: true })).toHaveCount(1);
  await expect.poll(async () => (await apiIn<{ thread: unknown }>(owner, 'GET', `/api/pages/${id}/threads/${t.id}`).catch(() => null))).toBeNull();
});

test('offline and back: typing offline and a comment made meanwhile merge, and no socket is closed with 4400', async () => {
  await open(owner, main);
  await open(member, main);
  await memberCtx.setOffline(true);
  await blockOf(member, 'İkinci satır').locator('.bn-inline-content').click();
  await member.keyboard.press('End');
  await member.keyboard.type(' Çevrimdışı ek.');
  // Meanwhile the owner comments.
  await selectWord(owner, 'İkinci satır', 'başka');
  await toolbar(owner).getByRole('button', { name: 'Yorum', exact: true }).click();
  await sendComment(owner, 'Bağlantı yokken eklendi');
  await memberCtx.setOffline(false);
  await expect(editorOf(member)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(marked(member, 'başka')).toBeVisible({ timeout: 10_000 });
  await expect(bodyOf(owner)).toContainText('Çevrimdışı ek.', { timeout: 10_000 });
  expect(await closes(member)).not.toContain(4400);
  expect(await closes(owner)).not.toContain(4400);
});

test('an old tab\'s device copy is never merged: the page keeps its comment, says so, and shows the copy read-only until "Sil" (P6-R80)', async () => {
  const id = await newPage('Eski kopya');
  await write(id, ['Yorumlanacak cümle burada.', 'Düz satır.'].join('\n\n'));
  await open(owner, id);
  await open(member, id);
  await selectWord(owner, 'Yorumlanacak cümle', 'Yorumlanacak');
  await toolbar(owner).getByRole('button', { name: 'Yorum', exact: true }).click();
  await sendComment(owner, 'Eski sekme bunu silmesin');
  await expect(marked(member, 'Yorumlanacak')).toBeVisible({ timeout: 5_000 });
  // What a Plan 5 tab leaves in its (unversioned) copy when it once loaded this page with the comment
  // from a shared copy: y-prosemirror deleted the text run it could not show, then its user typed offline.
  const old = new Y.Doc();
  for (const u of await roomState(owner, id, `?schema=${EDITOR_SCHEMA_VERSION}`)) Y.applyUpdate(old, u);
  const runs: Y.XmlText[] = [];
  const walk = (el: Y.XmlFragment | Y.XmlElement) => {
    for (const c of el.toArray()) {
      if (c instanceof Y.XmlText && (c.toDelta() as { attributes?: Record<string, unknown> }[]).some((d) => Object.keys(d.attributes ?? {}).some((k) => k.startsWith('comment--')))) runs.push(c);
      else if (c instanceof Y.XmlElement) walk(c);
    }
  };
  walk(old.getXmlFragment('blocknote'));
  expect(runs).toHaveLength(1);
  old.transact((tr) => runs[0]!._item!.delete(tr));
  writeBlocks(old, [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Eski sekmeden çevrimdışı satır', styles: {} }], children: [] } as unknown as Block], 'append');
  const copy = [...Y.encodeStateAsUpdate(old)];
  // The owner leaves the page; the old copy goes into IndexedDB under Plan 5's name, with the page's unsynced mark.
  await owner.goto('/');
  const uid = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const legacyName = `ern-page-${uid}-${id}`;
  await owner.evaluate(async ({ name, bytes, uid, id }) => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('updates', { autoIncrement: true });
        req.result.createObjectStore('custom');
      };
      req.onsuccess = () => {
        const tx = req.result.transaction('updates', 'readwrite');
        tx.objectStore('updates').add(new Uint8Array(bytes));
        tx.oncomplete = () => (req.result.close(), resolve());
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
    const key = `ern.unsynced.${uid}`;
    const marked = JSON.parse(localStorage.getItem(key) ?? '[]') as string[];
    localStorage.setItem(key, JSON.stringify([...marked, id]));
  }, { name: legacyName, bytes: copy, uid, id });
  // The new bundle opens the page: the copy is not merged; the page says so.
  await open(owner, id);
  await expect(owner.getByTestId('legacy-copy-notice')).toContainText('Güncellemeden önceki çevrimdışı değişiklikler uygulanmadı', { timeout: 10_000 });
  for (const page of [owner, member]) {
    await expect(marked(page, 'Yorumlanacak')).toBeVisible();
    await expect(blockOf(page, 'cümle burada.')).toHaveCount(1);
    await expect(bodyOf(page)).not.toContainText('Eski sekmeden çevrimdışı satır');
  }
  // "gözden geçir": the old copy, read-only and selectable, in its own window.
  await owner.getByTestId('legacy-copy-review').click();
  const text = owner.getByTestId('legacy-copy-text');
  await expect(text).toContainText('Eski sekmeden çevrimdışı satır');
  await expect(text).toContainText('Düz satır.');
  expect(await text.evaluate((el) => getComputedStyle(el).userSelect)).not.toBe('none');
  await text.selectText();
  expect(await owner.evaluate(() => getSelection()?.toString() ?? '')).toContain('Eski sekmeden çevrimdışı satır');
  // Reading it sent nothing.
  await expect(bodyOf(member)).not.toContainText('Eski sekmeden çevrimdışı satır');
  // "Sil": the copy and the mark go, and so does the notice.
  await owner.getByTestId('legacy-copy-delete').click();
  await expect(owner.getByTestId('legacy-copy-notice')).toHaveCount(0);
  await expect
    .poll(() => owner.evaluate(async (name) => ((await indexedDB.databases()).some((d) => d.name === name)), legacyName), { timeout: 10_000 })
    .toBe(false);
  expect(await owner.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '[]') as string[], `ern.unsynced.${uid}`)).not.toContain(id);
  // The D1 copy keeps the commented sentence and never got the old copy's line.
  const content = (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content`)).content;
  expect(content).toContain('Yorumlanacak cümle burada.');
  expect(content).not.toContain('Eski sekmeden çevrimdışı satır');
});
