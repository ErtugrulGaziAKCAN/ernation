import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { rowValues, seedViewsDb, VIEWS_ROWS } from './database-fixtures';
import { apiIn, createWatch, MEMBER, OWNER, signInViaUi } from './helpers';

// Plan 5 Task 4: the filter, sort and group menus, the quick filter chips and "Herkes için
// kaydet". Filters and sorts are the reader's draft (localStorage) until the owner saves them; a
// member with `view` keeps their own; a saved filter naming a project the member cannot see shows
// "Erişiminiz olmayan bir sayfa" to them; group changes are saved at once. Counts come from the
// fixture (`seedViewsDb`), never from constants. createWatch fails the run on any console error,
// Content-Security-Policy violation or unexpected ≥ 400 answer.

const { watch, errors, unexpected } = createWatch([/^(owner|member) 401 GET \/auth\/me$/]);

test.describe.configure({ mode: 'serial' });

let ownerCtx: BrowserContext;
let memberCtx: BrowserContext;
let owner: Page;
let member: Page;
let db = '';
let counts: Awaited<ReturnType<typeof seedViewsDb>>['counts'];
/** The `total` of the latest query answer each page got. */
const totals = new Map<Page, number>();

const bodyRows = (page: Page) => page.getByTestId('db-table').locator('tbody tr[data-row]');
const chips = (page: Page) => page.getByTestId('db-filter-chip');
const viewsSaved = (page: Page) => page.waitForResponse((r) => r.request().method() === 'PATCH' && new URL(r.url()).pathname === `/api/databases/${db}/views` && r.ok());
const lastTotal = (page: Page) => totals.get(page) ?? -1;
const savedView = async () => (await apiIn<{ database: { views: { filter: unknown; sorts: unknown[]; group_settings: Record<string, unknown> }[] } }>(owner, 'GET', `/api/databases/${db}`)).database.views[0]!;

async function openDb(page: Page) {
  await page.goto(`/p/${db}`);
  await expect(page.getByTestId('database-view')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('db-table')).toBeVisible();
}

/** "Filtre" › property: a new rule, its chip's popover open. */
async function addFilter(page: Page, property: string): Promise<Locator> {
  await page.getByTestId('db-filter-button').click();
  await page.getByRole('menu', { name: 'Filtre ekle' }).getByRole('menuitem', { name: property, exact: true }).click();
  const pop = page.locator('.db-rule-pop');
  await expect(pop).toBeVisible();
  return pop;
}

/** Picks `option` in the open option picker of `property`. */
async function pickOption(page: Page, scope: Locator, property: string, option: string) {
  await scope.getByTestId('db-rule-pick').click();
  await page.getByRole('listbox', { name: property }).getByRole('option', { name: option, exact: true }).click();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  ownerCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  memberCtx = await browser.newContext({ locale: 'tr-TR', viewport: { width: 1280, height: 800 } });
  owner = await ownerCtx.newPage();
  member = await memberCtx.newPage();
  for (const [page, who] of [
    [owner, 'owner'],
    [member, 'member'],
  ] as const) {
    watch(page, who);
    page.on('response', async (r) => {
      if (r.request().method() !== 'POST' || new URL(r.url()).pathname !== `/api/databases/${db}/query` || !r.ok()) return;
      const body = r.request().postDataJSON() as { ids?: unknown };
      if (body.ids) return;
      // A navigation can drop the body before it is read: that answer counts for nothing.
      const answer = (await r.json().catch(() => null)) as { total: number } | null;
      if (answer) totals.set(page, answer.total);
    });
  }
  await signInViaUi(owner, OWNER);
  await signInViaUi(member, MEMBER);
  const ts = (await apiIn<{ teamspace: { id: string } }>(owner, 'POST', '/api/teamspaces', { name: 'Filtre Ekibi', access: 'closed' })).teamspace.id;
  const seeded = await seedViewsDb(owner, ts);
  db = seeded.id;
  counts = seeded.counts;
  // The member may read the database only; the projects stay out of their sight.
  const memberId = (await apiIn<{ user: { id: string } }>(member, 'GET', '/auth/me')).user.id;
  await apiIn(owner, 'PUT', `/api/pages/${db}/share`, { principal: `u:${memberId}`, level: 'view' });
});

test.afterAll(async () => {
  await ownerCtx.close();
  await memberCtx.close();
  expect(errors).toEqual([]);
  expect(unexpected()).toEqual([]);
});

test('a status filter chip "Durum: Tamamlandı" leaves counts.durum.Tamamlandı rows', async () => {
  await openDb(owner);
  const pop = await addFilter(owner, 'Durum');
  await pickOption(owner, pop, 'Durum', 'Tamamlandı');
  await expect(chips(owner)).toHaveText(['Durum: Tamamlandı']);
  await expect.poll(() => lastTotal(owner)).toBe(counts.durum['Tamamlandı']);
  // The virtual table draws the rows near the window (Task 5): its row count is the view's, with the header and calculation rows.
  await expect(owner.getByTestId('db-table').locator('table')).toHaveAttribute('aria-rowcount', String(counts.durum['Tamamlandı']! + 2));
  // The owner's draft: "Sıfırla" and "Herkes için kaydet"; nothing saved.
  await owner.keyboard.press('Escape');
  await expect(owner.getByTestId('db-draft-save')).toHaveText('Herkes için kaydet');
  expect((await savedView()).filter).toBeNull();
  await owner.getByTestId('db-draft-reset').click();
  await expect(chips(owner)).toHaveCount(0);
  await expect.poll(() => lastTotal(owner)).toBe(VIEWS_ROWS);
});

/** The Monday-to-Sunday week of today (the user's default week start), as local days. */
function thisWeek(): Set<string> {
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const days = new Set<string>();
  for (let i = 0; i < 7; i++) {
    const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
    days.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  }
  return days;
}

/** The rows of the advanced editor's group at `level` (its own rows, not a nested group's). */
const levelRows = (editor: Locator, level: number) => editor.locator(`[data-testid="db-filter-group"][data-level="${level}"] > .db-filter-row`);

test('an advanced filter (Etiketler contains Acil) or (Sayı > 10 and Tarih this week) gives the rows the fixture predicts', async () => {
  await openDb(owner);
  await owner.getByTestId('db-filter-button').click();
  await owner.getByRole('menuitem', { name: 'Gelişmiş filtre ekle' }).click();
  const editor = owner.getByRole('dialog', { name: 'Filtre' });
  await expect(levelRows(editor, 1)).toHaveCount(1);
  // Where Etiketler contains Acil.
  const first = levelRows(editor, 1).nth(0);
  await first.getByTestId('db-rule-property').selectOption({ label: 'Etiketler' });
  await expect(first.getByTestId('db-rule-condition')).toHaveValue('contains');
  await pickOption(owner, first, 'Etiketler', 'Acil');
  // Or (Sayı > 10 and Tarih this week).
  await editor.locator('[data-level="1"] > .db-filter-actions').getByTestId('db-filter-add-group').click();
  await levelRows(editor, 1).nth(1).getByTestId('db-filter-join').selectOption('or');
  const group = levelRows(editor, 2);
  await group.nth(0).getByTestId('db-rule-property').selectOption({ label: 'Sayı' });
  await group.nth(0).getByTestId('db-rule-condition').selectOption({ label: 'büyüktür' });
  await group.nth(0).getByTestId('db-rule-value').fill('10');
  await group.nth(0).getByTestId('db-rule-value').press('Enter');
  await editor.locator('[data-level="2"] > .db-filter-actions').getByTestId('db-filter-add-rule').click();
  await group.nth(1).getByTestId('db-rule-property').selectOption({ label: 'Tarih' });
  await group.nth(1).getByTestId('db-rule-condition').selectOption({ label: 'bu hafta' });
  await expect(group.nth(1).getByTestId('db-filter-join')).toHaveValue('and');

  const week = thisWeek();
  const all = Array.from({ length: VIEWS_ROWS }, (_, i) => rowValues(i));
  const want = all.filter((r) => r.etiketler.includes('acil') || (r.sayi > 10 && week.has(r.tarih))).length;
  // The fixture's days always hold this week, so the nested "and" group adds rows to "Acil" alone (review M1).
  expect(want).toBeGreaterThan(all.filter((r) => r.etiketler.includes('acil')).length);
  await expect.poll(() => lastTotal(owner)).toBe(want);
  await owner.keyboard.press('Escape');
  await expect(owner.getByTestId('db-filter-advanced-chip')).toHaveText('3 kural');
  await owner.getByTestId('db-draft-reset').click();
  await expect(owner.getByTestId('db-chip-row')).toHaveCount(0);
});

test('a fourth nesting level cannot be added', async () => {
  await openDb(owner);
  await owner.getByTestId('db-filter-button').click();
  await owner.getByRole('menuitem', { name: 'Gelişmiş filtre ekle' }).click();
  const editor = owner.getByRole('dialog', { name: 'Filtre' });
  await editor.locator('[data-level="1"] > .db-filter-actions').getByTestId('db-filter-add-group').click();
  await editor.locator('[data-level="2"] > .db-filter-actions').getByTestId('db-filter-add-group').click();
  await expect(editor.locator('[data-testid="db-filter-group"][data-level="3"]')).toHaveCount(1);
  // The third level offers rules only: no group inside it, and its rule cannot become one.
  await expect(editor.locator('[data-level="3"] > .db-filter-actions').getByTestId('db-filter-add-group')).toBeDisabled();
  await expect(editor.locator('[data-level="3"] > .db-filter-actions').getByTestId('db-filter-add-rule')).toBeEnabled();
  await levelRows(editor, 3).nth(0).getByTestId('db-rule-more').click();
  await expect(owner.getByRole('menuitem', { name: 'Gruba dönüştür' })).toBeDisabled();
  await owner.keyboard.press('Escape');
  await owner.keyboard.press('Escape');
  await owner.getByTestId('db-draft-reset').click();
});

test('two sorts dragged into another order change the row order', async () => {
  await openDb(owner);
  // The title cell also holds the row's "Aç" button: its first line is the title.
  const firstTitle = async () => (await bodyRows(owner).first().locator('[data-property="title"]').innerText()).split('\n')[0]!.trim();
  await owner.getByTestId('db-sort-button').click();
  await owner.getByRole('menu', { name: 'Sırala' }).getByRole('menuitem', { name: 'Sayı', exact: true }).click();
  const menu = owner.locator('.db-sort-menu');
  await menu.getByTestId('db-sort-direction').first().selectOption('descending');
  await expect.poll(firstTitle).toBe(`Görev ${VIEWS_ROWS}`);
  await menu.getByTestId('db-sort-add').click();
  await owner.getByRole('menu', { name: 'Sıralama ekle' }).getByRole('menuitem', { name: 'Durum', exact: true }).click();
  await expect(menu.getByTestId('db-sort-row')).toHaveCount(2);
  // Durum first: the first status ("Başlanmadı", every 4th row), then Sayı descending.
  await menu.getByTestId('db-sort-handle').nth(1).dragTo(menu.getByTestId('db-sort-row').nth(0), { targetPosition: { x: 40, y: 4 } });
  await expect(menu.getByTestId('db-sort-property').nth(0).locator('option:checked')).toHaveText('Durum');
  const lastStart = Array.from({ length: VIEWS_ROWS }, (_, i) => i).filter((i) => rowValues(i).durum === 'bsl').at(-1)!;
  await expect.poll(firstTitle).toBe(rowValues(lastStart).title);
  await owner.keyboard.press('Escape');
  await expect(owner.getByTestId('db-sort-chip')).toContainText('Durum +1');
  await owner.getByTestId('db-draft-reset').click();
  await expect.poll(firstTitle).toBe('Görev 1');
});

test('a viewer’s filter is a personal draft that survives reload and is not saved', async () => {
  await openDb(member);
  const pop = await addFilter(member, 'Durum');
  await pickOption(member, pop, 'Durum', 'Tamamlandı');
  await member.keyboard.press('Escape');
  await expect.poll(() => lastTotal(member)).toBe(counts.durum['Tamamlandı']);
  // No save for them: the note says the change is theirs alone.
  await expect(member.getByTestId('db-draft-save')).toHaveCount(0);
  await expect(member.getByTestId('db-draft-bar')).toContainText('Bu değişiklikleri yalnız siz görüyorsunuz.');
  await member.reload();
  await expect(chips(member)).toHaveText(['Durum: Tamamlandı'], { timeout: 15_000 });
  await expect.poll(() => lastTotal(member)).toBe(counts.durum['Tamamlandı']);
  // The owner's view is unchanged.
  expect((await savedView()).filter).toBeNull();
  await openDb(owner);
  await expect(owner.getByTestId('db-chip-row')).toHaveCount(0);
  await member.getByTestId('db-draft-reset').click();
  await expect(chips(member)).toHaveCount(0);
});

test('the owner saves for everyone and the member sees it after reload', async () => {
  await openDb(owner);
  const pop = await addFilter(owner, 'Durum');
  await pickOption(owner, pop, 'Durum', 'Tamamlandı');
  await owner.keyboard.press('Escape');
  const saved = viewsSaved(owner);
  await owner.getByTestId('db-draft-save').click();
  await saved;
  await expect(owner.getByTestId('db-draft-bar')).toHaveCount(0);
  await expect(chips(owner)).toHaveText(['Durum: Tamamlandı']);
  expect((await savedView()).filter).toMatchObject({ and: [{ condition: 'equals', value: 'tmm' }] });
  await openDb(member);
  await expect(chips(member)).toHaveText(['Durum: Tamamlandı']);
  await expect(member.getByTestId('db-draft-bar')).toHaveCount(0);
  await expect.poll(() => lastTotal(member)).toBe(counts.durum['Tamamlandı']);
});

test('Sıfırla restores the saved filter', async () => {
  await openDb(owner);
  await chips(owner).first().click();
  await pickOption(owner, owner.locator('.db-rule-pop'), 'Durum', 'Başlanmadı');
  await owner.keyboard.press('Escape');
  await expect(chips(owner)).toHaveText(['Durum: Başlanmadı']);
  await expect.poll(() => lastTotal(owner)).toBe(counts.durum['Başlanmadı']);
  await owner.getByTestId('db-draft-reset').click();
  await expect(chips(owner)).toHaveText(['Durum: Tamamlandı']);
  await expect.poll(() => lastTotal(owner)).toBe(counts.durum['Tamamlandı']);
  await expect(owner.getByTestId('db-draft-bar')).toHaveCount(0);
});

test('a saved Proje filter on a project the member cannot see shows "Erişiminiz olmayan bir sayfa" to the member', async () => {
  await openDb(owner);
  // The status rule goes; a Proje rule on "Web sitesi" comes, saved for everyone.
  await chips(owner).first().click();
  await owner.locator('.db-rule-pop').getByTestId('db-rule-more').click();
  await owner.getByRole('menuitem', { name: 'Filtreyi sil' }).click();
  const pop = await addFilter(owner, 'Proje');
  await pop.getByTestId('db-rule-pick').click();
  await owner.getByRole('listbox', { name: 'Proje' }).getByRole('option', { name: 'Web sitesi' }).click();
  await owner.keyboard.press('Escape');
  await expect(chips(owner)).toHaveText(['Proje: Web sitesi']);
  const saved = viewsSaved(owner);
  await owner.getByTestId('db-draft-save').click();
  await saved;

  await openDb(member);
  await expect(chips(member)).toHaveText(['Proje: Erişiminiz olmayan bir sayfa']);
  await chips(member).first().click();
  const rule = member.locator('.db-rule-pop');
  await expect(rule.getByTestId('db-rule-hidden')).toHaveText('Erişiminiz olmayan bir sayfa');
  await expect(rule.getByTestId('db-rule-condition')).toBeDisabled();
  await member.keyboard.press('Escape');
  // The owner still holds the page's id.
  const stored = (await savedView()).filter as { and: { value: string }[] };
  expect(stored.and[0]!.value).toMatch(/^[0-9a-f-]{36}$/);
  await apiIn(owner, 'PATCH', `/api/databases/${db}/views`, { ops: [{ op: 'update', id: (await apiIn<{ database: { views: { id: string }[] } }>(owner, 'GET', `/api/databases/${db}`)).database.views[0]!.id, patch: { filter: null } }] });
});

test('group by Durum, hide "Sürüyor", hide empty groups, order descending', async () => {
  await openDb(owner);
  await owner.getByTestId('db-view-settings').click();
  await owner.getByRole('menuitem', { name: 'Grupla' }).click();
  const menu = owner.getByTestId('db-group-menu');
  let saved = viewsSaved(owner);
  await menu.getByLabel('Grupla', { exact: true }).selectOption({ label: 'Durum' });
  await saved;
  const shown = menu.getByRole('list', { name: 'Gösterilen gruplar' }).locator('.db-group-name');
  // A status's options group in its status groups' order (to do, in progress, complete), as the schema lists them.
  type Status = { name: string; config: { options: { id: string; name: string }[]; groups: { option_ids: string[] }[] } };
  const schema = await apiIn<{ database: { schema: { properties: Status[] } } }>(owner, 'GET', `/api/databases/${db}`);
  const durum = schema.database.schema.properties.find((p) => p.name === 'Durum')!.config;
  const order = durum.groups.flatMap((g) => g.option_ids).map((id) => durum.options.find((o) => o.id === id)!.name);
  await expect(shown).toHaveText(order);
  saved = viewsSaved(owner);
  await menu.getByRole('button', { name: '“Sürüyor” grubunu gizle' }).click();
  await saved;
  await expect(menu.getByRole('list', { name: 'Gizli gruplar' }).locator('.db-group-name')).toHaveText(['Sürüyor']);
  await expect.poll(() => lastTotal(owner)).toBe(VIEWS_ROWS - counts.durum['Sürüyor']!);
  saved = viewsSaved(owner);
  await menu.getByTestId('db-group-hide-empty').check();
  await saved;
  saved = viewsSaved(owner);
  await menu.getByTestId('db-group-order').selectOption('descending');
  await saved;
  await expect(shown).toHaveText(order.filter((n) => n !== 'Sürüyor').reverse());
  expect((await savedView()).group_settings).toMatchObject({ hidden: ['sry'], hide_empty: true, sort: 'descending' });
});
