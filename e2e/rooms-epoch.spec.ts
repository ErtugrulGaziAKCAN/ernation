import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { apiIn, createWatch, signInViaUi, stateDir } from './helpers';

// Plan 8 Task 5 (F24; P8-R76, R83): a device copy made under another rooms epoch is dropped before it
// syncs, with a notice, so offline edits kept from before a rollback cannot come back. The room tells
// its epoch in its hello and reads it for every connection; every socket says in its URL the epoch its
// document was loaded under, and the room closes a socket of another epoch with 4410 (the page then
// reloads without the copy). The first case stamps a copy with another epoch by hand; the others bump
// `meta.rooms_epoch` in the run's local D1, as the runbook does.

const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);
const offlineNoise = /WebSocket connection to .* failed|ERR_INTERNET_DISCONNECTED/;
// Whoever the earlier specs of the chain left as the owner (import-lock.spec.ts signs in the same way).
const OWNER = { email: 'uye2@ernation.test', password: 'e2e-sifre-uye-2' };

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;
let ts = '';

/** The runbook's bump, against the run's local D1. */
function bumpEpoch() {
  const root = join(__dirname, '..');
  const run = spawnSync(
    join(root, 'node_modules', '.bin', 'wrangler'),
    ['d1', 'execute', 'DB', '--local', '--persist-to', join(stateDir(), 'wrangler'), '--config', join(root, 'worker', 'wrangler.jsonc'),
      '--command', "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rooms_epoch'"],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CI: '1' } },
  );
  if (run.status !== 0) throw new Error(`wrangler d1 execute: ${run.stderr}`);
}

const editorOf = (page: Page) => page.getByTestId('page-editor');
const bodyOf = (page: Page) => page.getByTestId('editor-body');

async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}

async function typeAtEnd(page: Page, text: string) {
  await bodyOf(page).locator('.bn-inline-content').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Dönem', access: 'open' })).teamspace.id;
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors.filter((e) => !offlineNoise.test(e))).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('a device copy from before a rollback does not reappear, and the page says so', async () => {
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'Geri alınan' })).page.id;
  const uid = (await apiIn<{ user: { id: string } }>(owner, 'GET', '/auth/me')).user.id;
  const copy = `ern-page-${uid}-${id}`;
  const roomHas = async (text: string, page: Page = owner) => (await apiIn<{ content: string }>(page, 'GET', `/api/pages/${id}/content`)).content.includes(text);

  await open(owner, id);
  await typeAtEnd(owner, 'Temel metin.');
  await expect.poll(() => roomHas('Temel metin.'), { timeout: 10_000 }).toBe(true);

  // Offline edits stay on the device when the window closes (the browser asks first).
  await ctx.setOffline(true);
  await expect(owner.getByTestId('room-reconnecting')).toBeVisible();
  await typeAtEnd(owner, ' Bekleyen.');
  await owner.waitForTimeout(500);
  const asked = new Promise<void>((resolve) => owner.once('dialog', (d) => (void d.accept(), resolve())));
  const closed = owner.waitForEvent('close');
  await owner.close({ runBeforeUnload: true });
  await asked;
  await closed;

  // The copy on the device now belongs to another epoch (the room was rolled back since).
  await ctx.addInitScript((name) => {
    try {
      // Once per tab: a reload of the same tab keeps what the room stamped.
      if (sessionStorage.getItem('epoch-stamped')) return;
      sessionStorage.setItem('epoch-stamped', '1');
      localStorage.setItem(`ern.epoch.${name}`, '99');
    } catch {
      // storage blocked
    }
  }, copy);
  await ctx.setOffline(false);
  const back = await ctx.newPage();
  watch(back, 'owner');
  await back.goto(`/p/${id}`);
  await expect(editorOf(back)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(back.getByTestId('room-offline-dropped')).toHaveText('Çevrimdışı düzenlemeler atıldı: sayfa geri alındı.');
  await expect(bodyOf(back)).toContainText('Temel metin.');
  await expect(bodyOf(back)).not.toContainText('Bekleyen.');
  // Not in the room's copy of D1 either, a few flush intervals later.
  await back.waitForTimeout(3_000);
  expect(await roomHas('Bekleyen.', back)).toBe(false);
  // The copy is stamped with the room's epoch now: the next visit says nothing.
  await back.reload();
  await expect(editorOf(back)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(back.getByTestId('room-offline-dropped')).toHaveCount(0);
});

// P8-R78 and R83: the page is open while the room is rolled back (the epoch is bumped while it is
// offline): its reconnect says the old epoch, the room closes it with 4410 before any sync, the copy
// is deleted and the page reloads, showing the notice. The offline edit never reaches the room.
test('a stale epoch noticed after the copy opened cuts the socket before sync, deletes the copy and reloads', async () => {
  const page = await ctx.newPage();
  watch(page, 'owner');
  await page.goto('/');
  const id = (await apiIn<{ page: { id: string } }>(page, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'Geç fark' })).page.id;
  const roomHas = async (text: string) => (await apiIn<{ content: string }>(page, 'GET', `/api/pages/${id}/content`)).content.includes(text);

  await open(page, id);
  await typeAtEnd(page, 'Temel metin.');
  await expect.poll(() => roomHas('Temel metin.'), { timeout: 10_000 }).toBe(true);
  await ctx.setOffline(true);
  await expect(page.getByTestId('room-reconnecting')).toBeVisible();
  await typeAtEnd(page, ' Geç yazılan.');
  await page.waitForTimeout(500);
  bumpEpoch();
  const reloaded = page.waitForEvent('load');
  await ctx.setOffline(false);
  await reloaded;
  await expect(editorOf(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(page.getByTestId('room-offline-dropped')).toHaveText('Çevrimdışı düzenlemeler atıldı: sayfa geri alındı.');
  await expect(bodyOf(page)).toContainText('Temel metin.');
  await expect(bodyOf(page)).not.toContainText('Geç yazılan.');
  // The socket was cut before the sync: the edit never reached the room's copy of D1.
  await page.waitForTimeout(3_000);
  expect(await roomHas('Geç yazılan.')).toBe(false);
});

// R83 finding 1: the same page in two tabs. Neither can resurrect the room, whatever the shared
// copy's stamp says, because the room judges each socket by the epoch its own document was loaded under.
test('two tabs open on a page during a bump: both are refused and reload without the offline edit', async () => {
  const a = await ctx.newPage();
  watch(a, 'owner');
  await a.goto('/');
  const id = (await apiIn<{ page: { id: string } }>(a, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'İki sekme' })).page.id;
  const roomHas = async (text: string) => (await apiIn<{ content: string }>(a, 'GET', `/api/pages/${id}/content`)).content.includes(text);
  const b = await ctx.newPage();
  watch(b, 'owner');
  await open(a, id);
  await open(b, id);
  await typeAtEnd(a, 'Ortak metin.');
  await expect(bodyOf(b)).toContainText('Ortak metin.', { timeout: 5_000 });
  await expect.poll(() => roomHas('Ortak metin.'), { timeout: 10_000 }).toBe(true);
  await ctx.setOffline(true);
  await expect(b.getByTestId('room-reconnecting')).toBeVisible();
  await typeAtEnd(b, ' Sekmede kalan.');
  await b.waitForTimeout(500);
  bumpEpoch();
  const reloaded = Promise.all([a.waitForEvent('load'), b.waitForEvent('load')]);
  await ctx.setOffline(false);
  await reloaded;
  for (const p of [a, b]) {
    await expect(editorOf(p)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
    await expect(bodyOf(p)).toContainText('Ortak metin.');
    await expect(bodyOf(p)).not.toContainText('Sekmede kalan.');
  }
  await a.waitForTimeout(3_000);
  expect(await roomHas('Sekmede kalan.')).toBe(false);
});
