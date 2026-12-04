import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { rewindEpochSql } from '../shared/src/backup/epochs';
import { apiIn, createWatch, signInViaUi, stateDir } from './helpers';

// Plan 9 Task 2 (P9-R57, P9-R58, P9-R64): after a D1 Time Travel rewind no room writes the pre-rewind
// document back. The cases do what the runbook's SQL does to the run's local D1 (the rows go back to an
// earlier value, `rewindEpochSql()` moves both epochs); the open editor's room then fails its guard on its next
// D1 copy, resets itself and closes the socket with 4410, so the page shows Plan 8's stale notice and reloads
// the rewound text. The maintenance flag is not on: the guard alone must hold the line.

const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);
const offlineNoise = /WebSocket connection to .* failed|ERR_INTERNET_DISCONNECTED/;
const OWNER = { email: 'uye2@ernation.test', password: 'e2e-sifre-uye-2' };

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;
let ts = '';

const root = join(__dirname, '..');
/** `wrangler d1 execute` against the run's local D1; the result rows of the one statement. */
function d1(sql: string): Record<string, unknown>[] {
  const run = spawnSync(
    join(root, 'node_modules', '.bin', 'wrangler'),
    ['d1', 'execute', 'DB', '--local', '--persist-to', join(stateDir(), 'wrangler'), '--config', join(root, 'worker', 'wrangler.jsonc'), '--json', '--command', sql],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CI: '1' } },
  );
  if (run.status !== 0) throw new Error(`wrangler d1 execute: ${run.stderr}`);
  const out = JSON.parse(run.stdout) as { results?: Record<string, unknown>[] }[];
  return out.at(-1)?.results ?? [];
}
const quote = (v: unknown) => (v === null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
type Body = { content_json: string | null; content_md: string | null; content_text: string; search_body: string | null };
const bodyOf = (id: string) => d1(`SELECT content_json, content_md, content_text, search_body FROM pages WHERE id = '${id}'`)[0] as unknown as Body;
/** What the rewind does to the page: its body goes back to an earlier value. */
const putBody = (id: string, b: Body) =>
  d1(`UPDATE pages SET content_json = ${quote(b.content_json)}, content_md = ${quote(b.content_md)}, content_text = ${quote(b.content_text)}, search_body = ${quote(b.search_body)} WHERE id = '${id}'`);

const editor = (page: Page) => page.getByTestId('page-editor');
const body = (page: Page) => page.getByTestId('editor-body');

async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(editor(page)).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
}
async function typeAtEnd(page: Page, text: string) {
  await body(page).locator('.bn-inline-content').last().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Geri sarma', access: 'open' })).teamspace.id;
});

test.afterAll(async () => {
  await ctx.close();
  expect(errors.filter((e) => !offlineNoise.test(e))).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('after a rewind the open editor shows the rewound text and does not push its old text back', async () => {
  test.setTimeout(120_000);
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'Geri sarılan' })).page.id;
  const roomHas = async (text: string) => (await apiIn<{ content: string }>(owner, 'GET', `/api/pages/${id}/content`)).content.includes(text);
  await open(owner, id);
  await typeAtEnd(owner, 'Önceki metin.');
  await expect.poll(() => bodyOf(id).content_text, { timeout: 10_000 }).toContain('Önceki metin.');
  const earlier = bodyOf(id);
  await typeAtEnd(owner, ' Sonraki metin.');
  await expect.poll(() => bodyOf(id).content_text, { timeout: 10_000 }).toContain('Sonraki metin.');

  // The rewind: D1 goes back to the moment of `earlier`, both epochs move to fresh values.
  putBody(id, earlier);
  d1(rewindEpochSql());
  expect(bodyOf(id).content_text).not.toContain('Sonraki metin.');

  // The room still holds the later document and the editor is open: its next edit makes the room copy to D1.
  const dropped = owner.waitForEvent('load', { timeout: 30_000 });
  await typeAtEnd(owner, ' Eski odadan.');
  await dropped;
  await expect(editor(owner)).toHaveAttribute('data-synced', 'true', { timeout: 20_000 });
  await expect(owner.getByTestId('room-offline-dropped')).toHaveText('Çevrimdışı düzenlemeler atıldı: sayfa geri alındı.');
  await expect(body(owner)).toContainText('Önceki metin.');
  await expect(body(owner)).not.toContainText('Sonraki metin.');
  await expect(body(owner)).not.toContainText('Eski odadan.');
  // D1 holds the rewound text still, 35 s later: neither the room's old copy nor the edit made in it was written.
  await owner.waitForTimeout(35_000);
  expect(bodyOf(id).content_text).toBe(earlier.content_text);
  expect(await roomHas('Sonraki metin.')).toBe(false);
  expect(await roomHas('Eski odadan.')).toBe(false);
});

test('an unsent edit in the device copy is discarded after a rewind and Plan 8’s notice shows', async () => {
  test.setTimeout(120_000);
  const id = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title: 'Cihaz kopyası' })).page.id;
  await open(owner, id);
  await typeAtEnd(owner, 'Temel metin.');
  await expect.poll(() => bodyOf(id).content_text, { timeout: 10_000 }).toContain('Temel metin.');
  const earlier = bodyOf(id);
  // Offline: the edit stays in the device copy.
  await ctx.setOffline(true);
  await expect(owner.getByTestId('room-reconnecting')).toBeVisible();
  await typeAtEnd(owner, ' Bekleyen.');
  await owner.waitForTimeout(500);
  // The rewind happens meanwhile.
  putBody(id, earlier);
  d1(rewindEpochSql());
  const reloaded = owner.waitForEvent('load', { timeout: 30_000 });
  await ctx.setOffline(false);
  await reloaded;
  await expect(editor(owner)).toHaveAttribute('data-synced', 'true', { timeout: 20_000 });
  await expect(owner.getByTestId('room-offline-dropped')).toHaveText('Çevrimdışı düzenlemeler atıldı: sayfa geri alındı.');
  await expect(body(owner)).toContainText('Temel metin.');
  await expect(body(owner)).not.toContainText('Bekleyen.');
  await owner.waitForTimeout(3_000);
  expect(bodyOf(id).content_text).toBe(earlier.content_text);
});
