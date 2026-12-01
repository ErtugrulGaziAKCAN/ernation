import { readFileSync, statSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { rowValues, seedViewsDb, VIEWS_ROWS } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 5 Task 7: the chart view. The owner adds a Grafik view (grouped by Durum, the first status),
// switches it to a donut and a number, sums Sayı stacked by Etiketler, sees a status change from
// elsewhere within 2 s and exports PNG and SVG; a member who may only view sees the chart without
// its settings. Every value comes from the fixture (`rowValues`, `counts`). createWatch fails the
// run on any console error, Content-Security-Policy violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let db = '';
let chartView = '';
let counts: { durum: Record<string, number>; etiketler: Record<string, number> };
let props: Record<string, string> = {};

const viewsSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views` && r.ok());
const bars = (page: Page) => page.getByTestId('chart-bar');
const settings = (page: Page) => page.getByRole('dialog', { name: 'Grafik ayarları' });

async function openSettings(page: Page) {
  if (await settings(page).isVisible()) return settings(page);
  await page.getByTestId('chart-settings-open').click();
  await expect(settings(page)).toBeVisible();
  return settings(page);
}
/** Picks `value` in the settings select `testId` and waits for the view to be saved. */
async function choose(page: Page, testId: string, value: string) {
  const saved = viewsSaved(page);
  await (await openSettings(page)).getByTestId(testId).selectOption(value);
  await saved;
}
/** Each bar's category, series and value, in drawing order. */
const barValues = (page: Page) =>
  bars(page).evaluateAll((els) => els.map((e) => ({ category: e.getAttribute('data-category')!, series: e.getAttribute('data-series')!, value: Number(e.getAttribute('data-value')), height: Number(e.getAttribute('height')) })));

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 }, acceptDownloads: true });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  watch(owner, 'owner');
  watch(member, 'member');
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Grafik Ekibi', access: 'closed' })).teamspace.id;
  const seeded = await seedViewsDb(owner, ts);
  db = seeded.id;
  counts = seeded.counts;
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'view' });
  const schema = await apiIn<{ database: { schema: { properties: { id: string; name: string }[] } } }>(owner, 'GET', `/api/databases/${db}`);
  props = Object.fromEntries(schema.database.schema.properties.map((p) => [p.name, p.id]));
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('add a Grafik view; X = Durum shows one bar per status whose heights follow counts.durum', async () => {
  await owner.goto(`/p/${db}`);
  await expect(owner.getByTestId('db-table')).toBeVisible({ timeout: 15_000 });
  await owner.getByTestId('db-add-view').click();
  const saved = viewsSaved(owner);
  await owner.getByRole('dialog', { name: 'Görünüm ekle' }).locator('[data-testid="db-add-view-type"][data-type="chart"]').click();
  await saved;
  await expect(owner.getByTestId('chart-svg')).toBeVisible();
  chartView = new URL(owner.url()).searchParams.get('v')!;
  expect(chartView).toBeTruthy();
  await expect(bars(owner)).toHaveCount(Object.keys(counts.durum).length);
  const labels = await owner.getByTestId('chart-category').locator('title').allTextContents();
  const drawn = await barValues(owner);
  // Status options in their groups' order (to-do, in progress, complete), as the engine groups them.
  expect(labels).toEqual(['Başlanmadı', 'Sürüyor', 'Engelli', 'Tamamlandı']);
  expect(drawn.map((b) => b.value)).toEqual(labels.map((l) => counts.durum[l]));
  // Heights follow the counts: one px per row on every bar.
  const perRow = drawn[0]!.height / drawn[0]!.value;
  for (const b of drawn) expect(b.height / b.value).toBeCloseTo(perRow, 3);
  // The accessible summary names the chart and its first values; the hidden table has every one.
  await expect(owner.getByTestId('chart-svg')).toHaveAttribute('aria-label', new RegExp(`Başlanmadı: ${counts.durum['Başlanmadı']}`));
  await expect(owner.getByTestId('chart-view').locator('.chart-data tbody tr')).toHaveCount(4);
  // The keyboard moves the tooltip from bar to bar.
  await owner.getByTestId('chart-svg').focus();
  await owner.keyboard.press('ArrowRight');
  await expect(owner.getByTestId('chart-tooltip')).toContainText('Başlanmadı');
  await owner.keyboard.press('ArrowRight');
  await expect(owner.getByTestId('chart-tooltip')).toContainText(`Sürüyor${counts.durum['Sürüyor']}`);
});

test('switch to Halka, then Sayı', async () => {
  await choose(owner, 'chart-kind', 'donut');
  await expect(owner.getByTestId('chart-slice')).toHaveCount(4);
  const slices = await owner.getByTestId('chart-slice').evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-value'))));
  expect(slices.reduce((a, b) => a + b, 0)).toBe(VIEWS_ROWS);
  await expect(owner.getByTestId('chart-legend')).toContainText('Engelli');
  await choose(owner, 'chart-kind', 'number');
  await expect(owner.getByTestId('chart-number')).toHaveText(String(VIEWS_ROWS));
  await choose(owner, 'chart-kind', 'bar_v');
  await expect(bars(owner)).toHaveCount(4);
});

test('Y = sum of Sayı stacked by Etiketler', async () => {
  await choose(owner, 'chart-y', `sum:${props['Sayı']}`);
  await choose(owner, 'chart-stack', props['Etiketler']!);
  // The fixture's sums per (status, tag); a row without tags is in the empty stack.
  const want = new Map<string, number>();
  for (let i = 0; i < VIEWS_ROWS; i++) {
    const r = rowValues(i);
    for (const tag of r.etiketler.length ? r.etiketler : ['']) want.set(`${r.durum}|${tag}`, (want.get(`${r.durum}|${tag}`) ?? 0) + r.sayi);
  }
  await expect.poll(async () => (await barValues(owner)).length).toBe([...want.values()].filter((v) => v !== 0).length);
  const drawn = await barValues(owner);
  expect(new Map(drawn.map((b) => [`${b.category}|${b.series}`, b.value]))).toEqual(new Map([...want].filter(([, v]) => v !== 0)));
  await expect(owner.getByTestId('chart-legend')).toContainText('Acil');
  // Back to counting by status alone for the next steps.
  await choose(owner, 'chart-stack', '');
  await choose(owner, 'chart-y', 'count');
  await owner.keyboard.press('Escape');
  await expect(bars(owner)).toHaveCount(4);
});

test("editing a row's status updates the chart within 2 s", async () => {
  const before = Number(await owner.locator('[data-testid="chart-bar"][data-category="bsl"]').getAttribute('data-value'));
  const answer = await apiIn<{ rows: { id: string }[] }>(owner, 'POST', `/api/databases/${db}/query`, {
    filter: { property: props['Durum'], condition: 'equals', value: 'bsl' }, page_size: 1, properties: [],
  });
  await apiIn(owner, 'PATCH', `/api/pages/${answer.rows[0]!.id}/properties`, { values: { [props['Durum']!]: 'tmm' } });
  await expect(owner.locator('[data-testid="chart-bar"][data-category="bsl"]')).toHaveAttribute('data-value', String(before - 1), { timeout: 2_000 });
  await expect(owner.locator('[data-testid="chart-bar"][data-category="tmm"]')).toHaveAttribute('data-value', String(counts.durum['Tamamlandı']! + 1));
});

test('export PNG and SVG download non-empty files', async () => {
  // Data labels on: the file shows the formatted counts the screen shows.
  const saved = viewsSaved(owner);
  await (await openSettings(owner)).getByTestId('chart-toggle-data_labels').getByRole('switch').check();
  await saved;
  await owner.keyboard.press('Escape');
  await expect(owner.locator('.chart-value').first()).toBeVisible();
  const name = (await owner.locator('[data-testid="db-view-tab"][aria-selected="true"] .db-tab-name').textContent())!.trim();
  for (const [item, ext] of [['PNG olarak indir', 'png'], ['SVG olarak indir', 'svg']] as const) {
    await owner.getByTestId('chart-export').click();
    const menu = owner.getByRole('menu', { name: 'Dışa aktar' });
    const got = owner.waitForEvent('download');
    await menu.getByRole('menuitem', { name: item }).click();
    const file = await got;
    expect(file.suggestedFilename()).toBe(`${name}.${ext}`);
    const path = await file.path();
    expect(statSync(path).size).toBeGreaterThan(500);
    const head = readFileSync(path).subarray(0, 8);
    if (ext === 'png') expect([...head]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    else {
      const text = readFileSync(path, 'utf8');
      expect(text).toContain('<svg');
      // Colours are inlined: the file needs no stylesheet and names no CSS variable.
      expect(text).not.toContain('var(--');
      // What the screen shows (an option's name, a formatted count), nothing it does not: no option
      // ids, raw values, accessible summary, roles or test hooks (review I2).
      expect(text).toContain('>Başlanmadı<');
      expect(text).toContain(`>${counts.durum['Engelli']}<`);
      for (const gone of ['data-', 'aria-', 'role=', '"bsl"', 'tabindex']) expect(text).not.toContain(gone);
      // A well-formed SVG document: it parses without a parsererror, its namespace written once.
      expect(text.match(/xmlns=/g)).toHaveLength(1);
      expect(await owner.evaluate((t) => new DOMParser().parseFromString(t, 'image/svg+xml').getElementsByTagName('parsererror').length, text)).toBe(0);
    }
  }
});

test('a viewer sees the chart without the settings', async () => {
  await member.goto(`/p/${db}?v=${encodeURIComponent(chartView)}`);
  await expect(member.getByTestId('chart-svg')).toBeVisible({ timeout: 15_000 });
  await expect(bars(member)).toHaveCount(4);
  await expect(member.getByTestId('chart-settings-open')).toHaveCount(0);
  await expect(member.getByTestId('chart-export')).toBeVisible();
});
