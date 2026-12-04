import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { apiIn, createWatch, row, sidebar, signInViaUi, stateDir } from './helpers';

// Plan 8 Task 1: while the Notion import runs, what it made is read-only (an imported page's editor,
// title and database table) and says so, while an ordinary page next to it stays editable; the
// owner's Settings › Notion'dan taşıma shows the run and finishes it, after which the page edits.
// The import's own writes are Tasks 3–4: here the run's pages are stamped in the run's local D1
// (e2e/serve.mjs's `--persist-to`), as Workspace.importBatch will stamp them.

const { watch, errors, unexpected } = createWatch([/^owner 401 GET \/auth\/me$/]);

// settings.spec.ts made the first owner a member and İkinci Üye (share.spec.ts) the owner: the import
// is the owner's, so this spec signs in as that owner (as signup.spec.ts does).
const OWNER = { email: 'uye2@ernation.test', password: 'e2e-sifre-uye-2' };

test.describe.configure({ mode: 'serial' });

let ctx: BrowserContext;
let owner: Page;
let ts = '';
let P = '';
let Q = '';
let D = '';
let R = '';

/** Runs `sql` against the run's local D1. */
function sql(command: string) {
  const root = join(__dirname, '..');
  const run = spawnSync(
    join(root, 'node_modules', '.bin', 'wrangler'),
    ['d1', 'execute', 'DB', '--local', '--persist-to', join(stateDir(), 'wrangler'), '--config', join(root, 'worker', 'wrangler.jsonc'), '--command', command],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CI: '1' } },
  );
  if (run.status !== 0) throw new Error(`wrangler d1 execute: ${run.stderr}`);
}

const editorBody = (page: Page) => page.getByTestId('page-editor').locator('.ProseMirror').first();

async function open(page: Page, id: string) {
  await page.goto(`/p/${id}`);
  await expect(page.getByTestId('page-title')).toBeVisible({ timeout: 15_000 });
}

test.beforeAll(async ({ browser }) => {
  ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  owner = await ctx.newPage();
  watch(owner, 'owner');
  await signInViaUi(owner, OWNER);
  ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Taşıma', access: 'open' })).teamspace.id;
  const page = async (title: string) => (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/pages', { parent: { kind: 'teamspace', id: ts }, title })).page.id;
  Q = await page('Sıradan sayfa');
  P = await page('Notion sayfası');
  await apiIn(owner, 'PUT', `/api/pages/${P}/content`, { mode: 'replace', markdown: 'Notion’dan gelen metin' });
  D = (await apiIn<{ page: { id: string } }>(owner, 'POST', '/api/databases', { parent: { kind: 'teamspace', id: ts }, title: 'Notion tablosu', properties: [{ name: 'Puan', type: 'number' }] })).page.id;
  R = (await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${D}/rows`, { rows: [{ title: 'Notion satırı' }] })).rows[0]!.id;
  const run = (await apiIn<{ run: { id: string } }>(owner, 'POST', '/api/import/runs', {})).run.id;
  const now = Date.now();
  sql(
    `UPDATE pages SET import_run = '${run}' WHERE id IN ('${P}', '${D}', '${R}');
     UPDATE databases SET version = version + 1 WHERE page_id = '${D}';
     UPDATE pages SET dbv = (SELECT version FROM databases WHERE page_id = '${D}') WHERE id = '${R}';
     INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at) VALUES
       ('${P}', 'page', '${P}', 'h', '${run}', ${now}), ('${D}', 'database', '${D}', 'h', '${run}', ${now}), ('${R}', 'row', '${R}', 'h', '${run}', ${now});`,
  );
});

test.afterAll(async () => {
  // The owner-only maintenance flag is workspace state shared with every later spec (import-people,
  // rooms-epoch, ...): switch it off however the test ended, through the API Settings uses.
  try {
    await apiIn(owner, 'POST', '/api/workspace/maintenance', { on: false });
  } finally {
    await ctx.close();
  }
});

test('an imported page and table are read-only and say so; an ordinary page stays editable', async () => {
  await open(owner, P);
  await expect(owner.getByTestId('import-banner')).toHaveText('Bu sayfa Notion\'dan taşınıyor; taşıma bitene kadar salt okunur.');
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(editorBody(owner)).toHaveAttribute('contenteditable', 'false');
  await expect(owner.getByTestId('page-title')).toHaveAttribute('contenteditable', 'false');
  await expect(row(owner, 'Notion sayfası').getByTestId('import-badge')).toHaveText('Taşınıyor');
  await expect(row(owner, 'Sıradan sayfa').getByTestId('import-badge')).toHaveCount(0);

  await open(owner, D);
  await expect(owner.getByTestId('import-banner')).toBeVisible();
  await expect(owner.getByText('Notion satırı')).toBeVisible();
  await expect(owner.getByTestId('db-add-row')).toHaveCount(0);

  await open(owner, Q);
  await expect(owner.getByTestId('import-banner')).toHaveCount(0);
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(editorBody(owner)).toHaveAttribute('contenteditable', 'true');
  await editorBody(owner).click();
  await owner.keyboard.type('Sıradan sayfa yazılabilir');
  await expect(editorBody(owner)).toContainText('Sıradan sayfa yazılabilir');
  expect(unexpected(), errors.join('\n')).toEqual([]);
});

test('Ayarlar › Notion’dan taşıma shows the run and finishes it; the page then edits; a page open across the close is refused and reloads', async () => {
  test.setTimeout(150_000);
  // A page open in another tab while the run closes (Plan 8 Task 5, P8-R86): the close bumps the rooms epoch.
  const watcher = await ctx.newPage();
  await open(watcher, Q);
  await expect(watcher.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await sidebar(owner).getByRole('button', { name: /^Ayarlar(, .+)?$/ }).click();
  const win = owner.getByRole('dialog', { name: 'Ayarlar' });
  await win.getByRole('tab', { name: 'Notion\'dan taşıma' }).click();
  const panel = win.getByTestId('settings-import');
  await expect(panel.getByTestId('import-state')).toHaveText('Taşıma sürüyor.');
  await expect(panel.getByTestId('import-counts')).toContainText('Salt okunur sayfa');
  await panel.getByRole('button', { name: 'Yeni anahtar' }).click();
  await expect(panel.getByTestId('import-key').getByRole('textbox')).toHaveValue(/^eri_[A-Za-z0-9_-]{43}$/);
  // Throwing the run away asks first and says how many items go for good (Plan 8 Task 12); cancelled here.
  await panel.getByRole('button', { name: 'Taşımayı at' }).click();
  const discard = owner.getByRole('dialog', { name: 'Taşımayı at' });
  await expect(discard).toContainText('Taşımanın getirdiği 3 öğe');
  await expect(discard).toContainText('Geri alınamaz');
  await discard.getByRole('button', { name: 'Vazgeç' }).click();
  await expect(discard).toHaveCount(0);
  await panel.getByRole('button', { name: 'Taşımayı bitir' }).click();
  const confirm = owner.getByRole('dialog', { name: 'Taşımayı bitir' });
  await expect(confirm).toContainText('Bitirince Notion\'dan gelen sayfalar düzenlenebilir olur');
  await confirm.getByRole('button', { name: 'Taşımayı bitir' }).click();
  await expect(panel.getByTestId('import-state')).toHaveText('Taşıma tamamlandı.');
  await expect(panel.getByRole('button', { name: 'Taşımayı başlat' })).toHaveCount(0);
  // The close answer (Plan 8 Task 12): what the close dropped, kept on the run, copied as the JSON
  // `migrate close-report --answer <file>` reads.
  const answer = panel.getByTestId('import-close-answer');
  await expect(answer).toContainText('Kapatma yanıtı');
  await expect(answer).toContainText('0 ilişki');
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await answer.getByRole('button', { name: "JSON'u kopyala" }).click();
  await expect(owner.getByText('Kapatma yanıtı kopyalandı.')).toBeVisible();
  const copied = JSON.parse(await owner.evaluate(() => navigator.clipboard.readText())) as { run: { id: string; state: string }; relations_dropped: { count: number; items: unknown[] } };
  expect(copied.run.state).toBe('closed');
  expect(copied.relations_dropped).toEqual({ count: 0, items: [] });
  await owner.keyboard.press('Escape');

  // The watcher's socket drops and comes back (the app's own offline/online handling, no real network
  // loss): its reconnect says the old rooms epoch, the room answers 4410 and the page reloads.
  const reloaded = watcher.waitForEvent('load');
  await watcher.evaluate(() => window.dispatchEvent(new Event('offline')));
  await watcher.evaluate(() => window.dispatchEvent(new Event('online')));
  await reloaded;
  await expect(watcher.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await watcher.close();

  await open(owner, P);
  await expect(owner.getByTestId('import-banner')).toHaveCount(0);
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(editorBody(owner)).toHaveAttribute('contenteditable', 'true');
  await expect(row(owner, 'Notion sayfası').getByTestId('import-badge')).toHaveCount(0);

  // The room reset after a D1 restore (Plan 8 Task 12), last: it closes every open room. Confirmed, it
  // runs to the end, and the page then loads from D1 and edits.
  await sidebar(owner).getByRole('button', { name: /^Ayarlar(, .+)?$/ }).click();
  await win.getByRole('tab', { name: 'Notion\'dan taşıma' }).click();
  // The maintenance flag (P8-R101): the reset and the chunk reconcile wait for it, and say why (P8-R105).
  const maint = panel.getByTestId('maintenance-state');
  await expect(maint).toHaveText('Bakım kapalı.');
  await expect(panel.getByRole('button', { name: "Odaları D1'den yeniden yükle" })).toBeDisabled();
  await expect(panel.getByRole('button', { name: 'Sahipsiz dosya parçalarını temizle' })).toBeDisabled();
  await expect(panel.getByTestId('maintenance-needed')).toBeVisible();
  await panel.getByRole('button', { name: 'Bakımı aç' }).click();
  await expect(maint).toHaveText('Bakım açık: yazmalar bekliyor.');
  await expect(panel.getByTestId('maintenance-needed')).toHaveCount(0);
  await panel.getByRole('button', { name: "Odaları D1'den yeniden yükle" }).click();
  const reset = owner.getByRole('dialog', { name: "Odaları D1'den yeniden yükle" });
  await expect(reset).toContainText('Yalnız D1 geri yüklemesinden sonra yapın.');
  await reset.getByRole('button', { name: "Odaları D1'den yeniden yükle" }).click();
  // The reset loops over the rooms request by request, so its length follows the machine's load. The
  // dialog closes in the same render that raises the "done" toast (3.5 s): wait for that, not for a clock.
  await expect(reset).toHaveCount(0, { timeout: 90_000 });
  await expect(owner.getByText(/^Odalar sıfırlandı: \d+\.$/)).toBeVisible();
  // The page open behind Settings reopened in place and the room refused it (1013): it says so and
  // backs off instead of reconnecting every 100 ms.
  await expect(owner.getByTestId('room-maintenance')).toHaveCount(1, { timeout: 15_000 });
  await panel.getByRole('button', { name: 'Bakımı kapat' }).click();
  await expect(maint).toHaveText('Bakım kapalı.');
  await owner.keyboard.press('Escape');
  await open(owner, P);
  await expect(owner.getByTestId('page-editor')).toHaveAttribute('data-synced', 'true', { timeout: 15_000 });
  await expect(editorBody(owner)).toContainText('Notion’dan gelen metin');
  await expect(editorBody(owner)).toHaveAttribute('contenteditable', 'true');
  expect(unexpected(), errors.join('\n')).toEqual([]);
});
