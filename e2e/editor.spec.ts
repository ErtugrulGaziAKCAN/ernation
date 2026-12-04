import { EDITOR_SCHEMA_VERSION, writeBlocks, type Block } from '@ernation/shared';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 3 Task 5: the live page editor. The owner and the member, each in their own browser,
// edit one teamspace page together through its room (/api/rooms/:id): live text, cursor
// labels, read-only for a viewer, offline edits that merge on reconnect, the page's style and
// small text, the lock with "Bana aç", the cover after a reload, and an AI agent appending
// through MCP while the page is open. e2e/serve.mjs runs the rooms on short timings.

// Every new context asks /auth/me once while signed out; going offline makes the room's
// WebSocket fail until the network is back (those lines are the browser's own).
// The page taken away from the member is read once more when its tab shows it (Plan 4 P4-R35):
// 404, allowed for that page's id alone.
const EXPECTED = [/^(owner|member) 401 GET \/auth\/me$/];
const { watch, errors, unexpected } = createWatch(EXPECTED);
const offlineNoise = /WebSocket connection to .* failed|ERR_INTERNET_DISCONNECTED/;

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let ts = '';
let memberId = '';

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');
const moreButton = (page: Page) => page.getByTestId('topbar').getByRole('button', { name: 'Sayfa seçenekleri' });

async function newPage(title: string): Promise<string> {
  return (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title })).page.id;
}

/** Opens the page and waits until its room synced (typing starts after the first sync). */
async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

/** Puts the caret at the end of the last block and types. */
async function typeAtEnd(page: Page, text: string) {
  await bodyOf(page).locator('.bn-inline-content').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

async function editable(body: Locator) {
  return (await body.getAttribute('contenteditable')) === 'true';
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
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Canlı Ekip', access: 'open' })).teamspace.id;
  await apiIn(member, 'POST', `/api/teamspaces/${ts}/join`, {});
  memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors.filter((e) => !offlineNoise.test(e))).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('text typed by one person appears for the other within 2 s and survives a reload of both', async () => {
  const id = await newPage('Birlikte yazı');
  await open(owner, id);
  await open(member, id);
  await typeAtEnd(owner, 'Sahipten merhaba');
  await expect(bodyOf(member)).toContainText('Sahipten merhaba', { timeout: 2_000 });
  await typeAtEnd(member, ' ve üyeden selam');
  await expect(bodyOf(owner)).toContainText('Sahipten merhaba ve üyeden selam', { timeout: 2_000 });
  // One block: neither browser started a competing first paragraph.
  await expect(bodyOf(owner).locator('.bn-block-content')).toHaveCount(1);
  await Promise.all([owner.reload(), member.reload()]);
  for (const p of [owner, member]) {
    await expect(editorOf(p)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
    await expect(bodyOf(p)).toContainText('Sahipten merhaba ve üyeden selam');
  }
  // The D1 copy (search, export, MCP) follows within the shortened flush interval.
  await expect
    .poll(async () => (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content`)).content, { timeout: 10_000 })
    .toContain('Sahipten merhaba ve üyeden selam');
});

type RawSocket = { opened: boolean; code: number; reason: string; frames: number[][] };

/** A raw WebSocket to page `id`'s room from `page` (its session cookie), with `query`; sends `send` on open and closes after `ms`. */
function rawSocket(page: Page, id: string, query: string, send: number[][], ms: number): Promise<RawSocket> {
  return page.evaluate(
    ({ url, send, ms }) =>
      new Promise<RawSocket>((resolve) => {
        const ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        let opened = false;
        const frames: number[][] = [];
        ws.onopen = () => {
          opened = true;
          for (const m of send) ws.send(new Uint8Array(m));
        };
        ws.onmessage = (e) => {
          if (typeof e.data !== 'string') frames.push([...new Uint8Array(e.data as ArrayBuffer)]);
        };
        ws.onclose = (e) => resolve({ opened, code: e.code, reason: e.reason, frames });
        setTimeout(() => ws.close(), ms);
      }),
    { url: `${new URL(page.url()).origin.replace(/^http/, 'ws')}/api/rooms/${id}${query}`, send, ms },
  );
}

test('a tab without the current editor schema version can never write to a room (P6-R77)', async () => {
  const id = await newPage('Eski sekme');
  await open(owner, id);
  await typeAtEnd(owner, 'Sahibin metni kalır');
  await expect
    .poll(async () => (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content`)).content, { timeout: 10_000 })
    .toContain('Sahibin metni kalır');
  // The room's state, read over a current socket (sync step 1 with an empty state vector → step 2).
  const current = `?schema=${EDITOR_SCHEMA_VERSION}`;
  const read = await rawSocket(owner, id, current, [[0, 0, 1, 0]], 1_500);
  const doc = new Y.Doc();
  for (const f of read.frames) {
    const d = decoding.createDecoder(Uint8Array.from(f));
    if (decoding.readVarUint(d) === 0 && decoding.readVarUint(d) === 1) Y.applyUpdate(doc, decoding.readVarUint8Array(d));
  }
  expect(JSON.stringify(doc.getXmlFragment('blocknote').toJSON())).toContain('Sahibin metni kalır');
  // What an old tab does to content it cannot show: the body replaced (the text deleted), as one update.
  const before = Y.encodeStateVector(doc);
  const para: Block = { id: 'eski', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Eski sekme sildi', styles: {} }], children: [] } as unknown as Block;
  writeBlocks(doc, [para], 'replace');
  const e = encoding.createEncoder();
  encoding.writeVarUint(e, 0);
  encoding.writeVarUint(e, 2);
  encoding.writeVarUint8Array(e, Y.encodeStateAsUpdate(doc, before));
  const update = [...encoding.toUint8Array(e)];
  // No version (the Plan 5 bundle): the upgrade is refused, nothing opens.
  const none = await rawSocket(owner, id, '', [update], 3_000);
  expect(none.opened).toBe(false);
  // An older version: it opens, the room closes it with 4426 before reading what it sent at once.
  const older = await rawSocket(owner, id, `?schema=${EDITOR_SCHEMA_VERSION - 1}`, [update], 3_000);
  expect(older).toMatchObject({ opened: true, code: 4426, reason: 'update', frames: [] });
  await owner.waitForTimeout(1_500);
  await expect(bodyOf(owner)).toContainText('Sahibin metni kalır');
  await expect(bodyOf(owner)).not.toContainText('Eski sekme sildi');
  // The same update over a current socket does land (the probe works).
  const landed = await rawSocket(owner, id, current, [update], 1_500);
  expect(landed.opened).toBe(true);
  await expect(bodyOf(owner)).toContainText('Eski sekme sildi', { timeout: 5_000 });
  await expect(bodyOf(owner)).not.toContainText('Sahibin metni kalır');
});

test("the other person's cursor label shows their name", async () => {
  const id = await newPage('İmleçler');
  await open(owner, id);
  await open(member, id);
  await typeAtEnd(member, 'Üye yazıyor');
  const label = bodyOf(owner).locator('.bn-collaboration-cursor__label');
  await expect(label).toHaveText(MEMBER.name);
  // Shown while the person is active ("activity"), in their palette colour.
  await expect(bodyOf(owner).locator('.bn-collaboration-cursor__base[data-active]')).toHaveCount(1);
  const style = await bodyOf(owner).locator('.bn-collaboration-cursor__base').getAttribute('style');
  expect(style).toMatch(/--cursor-color: var\(--[a-z]+-text\)/);
});

test('a viewer sees live text but cannot type', async () => {
  const id = await newPage('Salt okunur not');
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'view' });
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `tm:${ts}`, level: 'none' });
  await open(owner, id);
  await open(member, id);
  await expect(member.getByTestId('read-only-chip')).toHaveText('Salt okunur');
  await expect(owner.getByTestId('read-only-chip')).toHaveCount(0);
  expect(await editable(bodyOf(member))).toBe(false);
  await typeAtEnd(owner, 'Herkes okusun');
  await expect(bodyOf(member)).toContainText('Herkes okusun', { timeout: 2_000 });
  await bodyOf(member).click();
  await member.keyboard.type('izinsiz');
  await owner.waitForTimeout(500);
  await expect(bodyOf(owner)).not.toContainText('izinsiz');
  await expect(bodyOf(member)).not.toContainText('izinsiz');
});

test('offline edits merge after reconnecting', async () => {
  const id = await newPage('Çevrimdışı');
  await open(owner, id);
  await open(member, id);
  await typeAtEnd(owner, 'Başlangıç.');
  await expect(bodyOf(member)).toContainText('Başlangıç.');
  await memberCtx.setOffline(true);
  await expect(member.getByTestId('room-reconnecting')).toHaveText(
    'Yeniden bağlanıyor… Değişiklikleriniz bağlantı gelince kaydedilecek.',
  );
  await typeAtEnd(member, ' Üye çevrimdışı yazdı.');
  await typeAtEnd(owner, ' Sahip çevrimiçi yazdı.');
  await owner.waitForTimeout(500);
  await expect(bodyOf(owner)).not.toContainText('Üye çevrimdışı yazdı.');
  await memberCtx.setOffline(false);
  for (const p of [owner, member]) {
    await expect(bodyOf(p)).toContainText('Üye çevrimdışı yazdı.', { timeout: 10_000 });
    await expect(bodyOf(p)).toContainText('Sahip çevrimiçi yazdı.', { timeout: 10_000 });
  }
  await expect(member.getByTestId('room-reconnecting')).toHaveCount(0);
});

test('unsynced edits: leaving asks in the app, closing asks in the browser, and the edits arrive once online (F2)', async () => {
  const id = await newPage('Gönderilmemiş');
  const roomHas = async (text: string) =>
    (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content`)).content.includes(text);
  await open(member, id);
  await typeAtEnd(member, 'Önce.');
  await expect.poll(() => roomHas('Önce.')).toBe(true);

  // Offline: typed text waits; a new tab (⌘T) asks first. Stay keeps the page, leave goes home.
  await memberCtx.setOffline(true);
  await expect(member.getByTestId('room-reconnecting')).toBeVisible();
  await typeAtEnd(member, ' Sekmede bekleyen.');
  await member.keyboard.press('Control+KeyT');
  const confirm = member.getByRole('dialog', { name: 'Gönderilmemiş değişiklikler' });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Kaydedilmemiş değişiklikler var. Bağlantı gelince gönderilecek; şimdi çıkarsan bu cihazda saklanır.');
  await confirm.getByRole('button', { name: 'Sayfada kal' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(bodyOf(member)).toContainText('Sekmede bekleyen.');
  await member.keyboard.press('Control+KeyT');
  await member.getByRole('dialog', { name: 'Gönderilmemiş değişiklikler' }).getByRole('button', { name: 'Yine de çık' }).click();
  await expect(editorOf(member)).toHaveCount(0);
  // Back online: the room kept in the background delivers it, with the page no longer shown.
  await memberCtx.setOffline(false);
  await expect.poll(() => roomHas('Sekmede bekleyen.'), { timeout: 15_000 }).toBe(true);

  // Closing the window while offline: the browser asks (beforeunload); the edit stays on the
  // device and the next start sends it.
  const second = await memberCtx.newPage();
  watch(second, 'member');
  await open(second, id);
  await memberCtx.setOffline(true);
  await expect(second.getByTestId('room-reconnecting')).toBeVisible();
  await typeAtEnd(second, ' Pencerede kalan.');
  // A person reads the browser's question before leaving; the device's copy is written meanwhile.
  await second.waitForTimeout(500);
  const asked = new Promise<string>((resolve) => second.once('dialog', (d) => (resolve(d.type()), void d.accept())));
  const closed = second.waitForEvent('close');
  await second.close({ runBeforeUnload: true });
  expect(await asked).toBe('beforeunload');
  await closed;
  await memberCtx.setOffline(false);
  expect(await roomHas('Pencerede kalan.')).toBe(false);
  // The next start shows another page (a restored tab would open this one and send it itself):
  // the start-up flush opens this page's room in the background.
  const other = await newPage('Başka sayfa');
  const third = await memberCtx.newPage();
  watch(third, 'member');
  await open(third, other);
  await expect.poll(() => roomHas('Pencerede kalan.'), { timeout: 15_000 }).toBe(true);
  // Delivered: this page's copy on the device is gone and nothing is marked unsynced.
  await expect
    .poll(() => third.evaluate(async (page) => (await indexedDB.databases()).map((d) => d.name ?? '').filter((n) => n.endsWith(page)), id), { timeout: 10_000 })
    .toEqual([]);
  await expect
    .poll(() => third.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('ern.unsynced.'))), { timeout: 10_000 })
    .toEqual([]);
  await third.close();
});

test('two tabs of one browser on a page: one types offline and closes; the other leaving the page sends those edits, never deletes them (P6-R75)', async () => {
  const id = await newPage('İki sekme');
  const roomHas = async (text: string) =>
    (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content`)).content.includes(text);
  // Tab A and tab B share the page's device copy (one IndexedDB database per account and page).
  const a = await memberCtx.newPage();
  watch(a, 'member');
  const b = await memberCtx.newPage();
  watch(b, 'member');
  await open(a, id);
  await open(b, id);
  await typeAtEnd(a, 'Önce.');
  await expect.poll(() => roomHas('Önce.')).toBe(true);
  await expect(bodyOf(b)).toContainText('Önce.');
  // B types offline and its window closes (the browser asks; the edit stays in the device copy).
  await memberCtx.setOffline(true);
  await expect(b.getByTestId('room-reconnecting')).toBeVisible();
  await typeAtEnd(b, ' B çevrimdışı yazdı.');
  await b.waitForTimeout(500);
  const asked = new Promise<string>((resolve) => b.once('dialog', (d) => (resolve(d.type()), void d.accept())));
  const closed = b.waitForEvent('close');
  await b.close({ runBeforeUnload: true });
  expect(await asked).toBe('beforeunload');
  await closed;
  // Back online, A (which never had B's edit in its document) leaves the page inside the app: its
  // room reads the copy again before it goes, so B's edit reaches the room instead of being deleted.
  await memberCtx.setOffline(false);
  await expect(a.getByTestId('room-reconnecting')).toHaveCount(0, { timeout: 15_000 });
  await a.keyboard.press('Control+KeyT');
  await expect(editorOf(a)).toHaveCount(0);
  await expect.poll(() => roomHas('B çevrimdışı yazdı.'), { timeout: 15_000 }).toBe(true);
  // Delivered: the copy is gone and nothing is marked unsynced.
  await expect
    .poll(() => a.evaluate(async (page) => (await indexedDB.databases()).map((d) => d.name ?? '').filter((n) => n.endsWith(page)), id), { timeout: 10_000 })
    .toEqual([]);
  await expect
    .poll(() => a.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('ern.unsynced.'))), { timeout: 10_000 })
    .toEqual([]);
  await a.close();
});

test('Style Serif and Small text apply for both people without reload', async () => {
  const id = await newPage('Stilli sayfa');
  await open(owner, id);
  await open(member, id);
  await typeAtEnd(owner, 'Yazı tipi denemesi');
  await moreButton(owner).click();
  const menu = owner.getByRole('menu');
  await menu.getByRole('menuitemradio', { name: /Serif/ }).click();
  await menu.getByRole('menuitemcheckbox', { name: 'Küçük metin' }).click();
  await owner.keyboard.press('Escape');
  for (const p of [owner, member]) {
    const frame = p.getByTestId('page-frame');
    await expect(frame).toHaveAttribute('data-font', 'serif');
    await expect(frame).toHaveClass(/small-text/);
    await expect(p.getByTestId('page-title')).toHaveCSS('font-family', /Source Serif 4/);
    await expect(bodyOf(p).locator('.bn-inline-content').first()).toHaveCSS('font-family', /Source Serif 4/);
    await expect(bodyOf(p).locator('.bn-inline-content').first()).toHaveCSS('font-size', '14px');
  }
  // Stored on the page: a reload keeps it.
  await member.reload();
  await expect(member.getByTestId('page-frame')).toHaveAttribute('data-font', 'serif');
  await expect(editorOf(member)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await moreButton(owner).click();
  await owner.getByRole('menu').getByRole('menuitemradio', { name: /Mono/ }).click();
  await owner.keyboard.press('Escape');
  await expect(member.getByTestId('page-frame')).toHaveAttribute('data-font', 'mono');
});

test('a locked page is read-only until "Bana aç"; the other person stays locked', async () => {
  const id = await newPage('Kilitli sayfa');
  await open(owner, id);
  await open(member, id);
  await typeAtEnd(owner, 'Kilitten önce');
  await moreButton(owner).click();
  await owner.getByRole('menu').getByRole('menuitem', { name: 'Sayfayı kilitle' }).click();
  await owner.keyboard.press('Escape');
  for (const p of [owner, member]) {
    await expect(p.getByTestId('lock-banner')).toContainText('Bu sayfa kilitli.');
    await expect.poll(() => editable(bodyOf(p))).toBe(false);
  }
  await member.getByTestId('lock-banner').getByRole('button', { name: 'Bana aç' }).click();
  await expect(member.getByTestId('lock-banner')).toHaveCount(0);
  await expect.poll(() => editable(bodyOf(member))).toBe(true);
  await typeAtEnd(member, ' ve kilitliyken üye');
  await expect(bodyOf(owner)).toContainText('Kilitten önce ve kilitliyken üye', { timeout: 2_000 });
  await expect(owner.getByTestId('lock-banner')).toBeVisible();
  expect(await editable(bodyOf(owner))).toBe(false);
  // A reload ends "Bana aç" (it lives in the tab's memory only).
  await member.reload();
  await expect(member.getByTestId('lock-banner')).toBeVisible();
  await expect(editorOf(member)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  // "Herkese aç" unlocks the page for everyone, live.
  await owner.getByTestId('lock-banner').getByRole('button', { name: 'Herkese aç' }).click();
  for (const p of [owner, member]) {
    await expect(p.getByTestId('lock-banner')).toHaveCount(0);
    await expect.poll(() => editable(bodyOf(p))).toBe(true);
  }
});

test('cover set by one person shows after a reload', async () => {
  const id = await newPage('Kapaklı sayfa');
  await open(owner, id);
  await open(member, id);
  await owner.locator('.page-header').hover();
  await owner.getByRole('button', { name: 'Kapak ekle' }).click();
  await expect(owner.getByTestId('page-cover')).toBeVisible();
  // Live for the other person, and stored: both reloads keep it.
  await expect(member.getByTestId('page-cover')).toBeVisible();
  await Promise.all([owner.reload(), member.reload()]);
  for (const p of [owner, member]) await expect(p.getByTestId('page-cover')).toBeVisible();
  // Taken away again by the other person, live.
  await expect(editorOf(owner)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await member.locator('.page-cover').hover();
  await member.getByRole('button', { name: 'Kaldır' }).click();
  await expect(owner.getByTestId('page-cover')).toHaveCount(0);
});

test('an agent token appends text through MCP update-page while the page is open; it appears without reload', async () => {
  const id = await newPage('Ajanlı sayfa');
  await open(member, id);
  await typeAtEnd(member, 'Üyenin satırı');
  const { token } = await apiIn<{ token: string }>(owner, 'POST', '/api/tokens', { label: 'Editör ajanı' });
  const res = await owner.request.post('/mcp', {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18' },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'update-page', arguments: { id, content: { mode: 'append', markdown: 'Ajanın eklediği satır' } } },
    },
  });
  expect(res.status()).toBe(200);
  const text = await res.text();
  expect(text).not.toContain('"isError":true');
  await expect(bodyOf(member)).toContainText('Ajanın eklediği satır', { timeout: 5_000 });
  await expect(bodyOf(member)).toContainText('Üyenin satırı');
});

test('a level raised or lowered while the page is open applies without a reload', async () => {
  const closed = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Kapalı Seviye', access: 'closed' })).teamspace.id;
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: closed }, title: 'Seviyesi değişen' })).page.id;
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'view' });
  await open(owner, id);
  await open(member, id);
  await expect(member.getByTestId('read-only-chip')).toBeVisible();
  expect(await editable(bodyOf(member))).toBe(false);
  // Raised to "content edit": the room tells the open client once its 2 s recheck runs (on the
  // owner's next edit), and the client reads the page again.
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'edit_content' });
  await owner.waitForTimeout(2_200);
  await typeAtEnd(owner, 'Sahip yazdı.');
  await expect.poll(() => editable(bodyOf(member)), { timeout: 10_000 }).toBe(true);
  await expect(member.getByTestId('read-only-chip')).toHaveCount(0);
  await typeAtEnd(member, ' Üye artık yazabiliyor.');
  await expect(bodyOf(owner)).toContainText('Sahip yazdı. Üye artık yazabiliyor.', { timeout: 2_000 });
  // "Content edit" is below `edit`: no page options in the "⋯" menu.
  await moreButton(member).click();
  await expect(member.getByRole('menu').getByRole('menuitemcheckbox', { name: 'Küçük metin' })).toHaveCount(0);
  await member.keyboard.press('Escape');
  // Lowered back to view: read-only again, live.
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'view' });
  await owner.waitForTimeout(2_200);
  await typeAtEnd(owner, ' Son.');
  await expect.poll(() => editable(bodyOf(member)), { timeout: 10_000 }).toBe(false);
  await expect(member.getByTestId('read-only-chip')).toBeVisible();
});

test('access taken away while the page is open shows the no-access state, with no reconnect loop', async () => {
  // A page of a closed teamspace the member is not in, shared with them alone.
  const closed = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Kapalı Oda', access: 'closed' })).teamspace.id;
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: closed }, title: 'Erişimi kalkan sayfa' })).page.id;
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'edit' });
  await open(member, id);
  await expect(member.getByTestId('read-only-chip')).toHaveCount(0);
  const sockets: string[] = [];
  member.on('websocket', (ws) => sockets.push(ws.url()));
  EXPECTED.push(new RegExp(`^member 404 GET /api/pages/${id}$`));
  await apiIn(owner, 'PUT', `/api/pages/${id}/share`, { principal: `u:${memberId}`, level: 'none' });
  // The room rechecks on the member's next message once ROOM_RECHECK_MS (2 s here) passed.
  await member.waitForTimeout(2_200);
  await typeAtEnd(member, 'son yazı');
  await expect(member.getByText('Bu sayfaya erişiminiz kalmadı.').or(member.getByText('Sayfa bulunamadı.'))).toBeVisible({ timeout: 10_000 });
  await member.waitForTimeout(3_000);
  expect(sockets).toEqual([]);
  await expect(member.getByTestId('room-reconnecting')).toHaveCount(0);
});
